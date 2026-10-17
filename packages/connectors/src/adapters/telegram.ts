import { stat } from "node:fs/promises";
import { load } from "cheerio";
import { z } from "zod";
import { adapterCapabilities, defaultHttpClient, failedDiscovery, sourceAccess, sourceCoverage } from "../common.js";
import { decodeText, extractHtml } from "../extraction.js";
import { canonicalUrl, contentHashes, sha256 } from "../hash.js";
import { extractBuildingFacts, extractStructuredFacts, parseSourceDate } from "../facts.js";
import { validatePublicUrl } from "../http.js";
import { matchSourceTarget, projectSearchName, sourceTargetFromRecord } from "../entity-match.js";
import { bestImageSrcset, createImageCandidate } from "../image-candidates.js";
import { publicFactualProjection } from "./page.js";
import { publicWebSearchAdapter } from "./public-web.js";
import { collectTelegramHistory } from "../telegram-history.js";
import type { ConnectorContext, DiscoveryInput, DiscoveryResult, FetchResult, NormalizedSourceRecord, SourceAdapter, SourceIdentityMatch, SourceRecord, SourceTarget } from "../types.js";

const COVERAGE = sourceCoverage("Публичные превью или явно настроенная авторизованная история доступных публичных каналов через Telethon; продолжение — курсором before. Без списка каналов — не более пяти кандидатов двух запросов веб-поиска.", [
  "Превью и поиск не подтверждают полноту истории канала, редактирований или медиа; недоступность страницы не означает отсутствие публикаций.",
  "Публичный просмотр не является правом использовать сообщения для обучения или работы ИИ.",
  "Bot API не предоставляет произвольную чужую историю.",
  "Индекс, имя канала и строка поиска — только обнаружение кандидатов, не доказательство принадлежности или официального статуса; проверяется текст самой публикации.",
  "Публично разрешается только отдельная фактическая проекция целевого текста; полный текст, контакты и медиа по умолчанию остаются приватными.",
]);
interface TelegramPost {
  id: string;
  channel: string;
  text: string;
  url: string;
  publishedAt: string | null;
  author: string | null;
  forwardUrl: string | null;
  forwardName: string | null;
  channelName: string | null;
  destinationUrls: string[];
  media: { type: string; url: string | null }[];
}

const telegramPostSchema: z.ZodType<TelegramPost> = z.object({
  id: z.string().regex(/^\d{1,12}$/), channel: z.string().regex(/^[A-Za-z0-9_]{5,32}$/),
  text: z.string().max(200_000), url: z.string().regex(/^https:\/\/t\.me\/[A-Za-z0-9_]+\/\d+$/),
  publishedAt: z.string().nullable(), author: z.string().nullable(), forwardUrl: z.string().nullable(), forwardName: z.string().nullable(),
  channelName: z.string().max(500).nullable(), destinationUrls: z.array(z.string().url()).max(100),
  media: z.array(z.object({ type: z.string(), url: z.string().nullable() })).max(100),
});

const channelSchema = z.string().regex(/^[A-Za-z0-9_]{5,32}$/).refine(value => !/^(?:joinchat|addlist|addstickers|addemoji|share|proxy|socks|login|confirmphone|setlanguage|invoice|boost)$/i.test(value));
const cursorSchema = z.object({ v: z.literal(1), scope: z.string().length(64), index: z.number().int().min(0).max(31),
  before: z.string().regex(/^\d{1,12}$/).optional(), channels: z.array(channelSchema).min(1).max(5).optional() }).strict();

function publicChannelUrl(value: string): { url: URL; channel: string } {
  const url = validatePublicUrl(value, ["t.me"]);
  const channel = url.pathname.match(/^\/(?:s\/)?([A-Za-z0-9_]{5,32})(?:\/\d{1,12})?\/?$/)?.[1];
  if (url.protocol !== "https:" || url.hostname !== "t.me" || !channel || !channelSchema.safeParse(channel).success) throw new Error("Нужен HTTPS URL публичного канала или публикации t.me; приглашения и служебные ссылки не поддерживаются.");
  return { url, channel };
}

function telegramScope(channels: string[], query: string, target: SourceTarget | undefined, automatic: boolean, transport = "public"): string {
  return sha256(JSON.stringify({ channels: channels.map(value => value.toLowerCase()), query, target: target ?? null, automatic, transport }));
}

function telegramSelection(input: DiscoveryInput, context?: ConnectorContext) {
  const transport = context?.settings?.telegramTransport ?? process.env.TELEGRAM_TRANSPORT ?? "public";
  if (transport !== "public" && transport !== "telethon") throw new Error("telegramTransport должен быть public или telethon.");
  const configured = context?.settings?.channels;
  if (configured !== undefined && (!Array.isArray(configured) || configured.length > 32 || configured.some(value => !channelSchema.safeParse(value).success))) {
    throw new Error("channels должен содержать не более 32 публичных имен каналов Telegram; пустой список включает разрешенное автоматическое обнаружение.");
  }
  const ids = { ...input.region?.externalIds, ...input.externalIds };
  const supplied = input.url ? publicChannelUrl(input.url) : undefined;
  const channel = ids.channel !== undefined ? String(ids.channel) : supplied?.channel;
  if (channel && !channelSchema.safeParse(channel).success) throw new Error("Некорректное имя публичного канала.");
  if (channel && supplied && channel.toLowerCase() !== supplied.channel.toLowerCase()) throw new Error("URL и externalIds.channel задают разные каналы.");
  let channels: string[] = channel ? [channel] : Array.isArray(configured) ? configured : [];
  if (channel && Array.isArray(configured) && configured.length && !configured.some((value: string) => value.toLowerCase() === channel.toLowerCase())) throw new Error("Канал не входит в настроенный список channels.");
  if (!channels.length && Array.isArray(context?.settings?.linkedSocialProfiles)) {
    const linked = context.settings.linkedSocialProfiles.flatMap(value => {
      if (!value || typeof value !== "object" || value.platform !== "telegram" || typeof value.url !== "string") return [];
      try { return [publicChannelUrl(value.url).channel]; } catch { return []; }
    });
    channels = [...new Set(linked)].slice(0, 5);
  }
  const automatic = !channels.length;
  const target = sourceTargetFromRecord({ externalId: "query", url: "https://t.me/", data: { target: input.target } });
  if (input.target !== undefined && !target) throw new Error("Нужен корректный целевой ЖК.");
  const name = projectSearchName(target?.projectName ?? target?.projectAliases?.[0] ?? "");
  const rawQuery = input.query ?? supplied?.url.searchParams.get("q") ?? context?.settings?.query ?? "";
  if (typeof rawQuery !== "string" || rawQuery.trim().length > 200 || /[\u0000-\u001f]/.test(rawQuery)) throw new Error("Поиск Telegram принимает строку длиной не более 200 символов.");
  const query = rawQuery.trim() || (automatic ? name : "");
  if (query.length > 200 || /[\u0000-\u001f]/.test(query)) throw new Error("Имя ЖК превышает допустимую строку поиска Telegram.");
  let index = 0;
  let before = supplied?.url.searchParams.get("before") ?? undefined;
  if (before && !/^\d{1,12}$/.test(before)) throw new Error("Некорректный курсор before Telegram.");
  if (input.cursor) {
    if (/^\d{1,12}$/.test(input.cursor) && channels.length === 1) before = input.cursor;
    else {
      if (input.cursor.length > 1_024 || !/^[A-Za-z0-9_-]+$/.test(input.cursor)) throw new Error("Недопустимый ограниченный курсор Telegram.");
      const cursor = cursorSchema.parse(JSON.parse(Buffer.from(input.cursor, "base64url").toString("utf8")));
      if (automatic) {
        if (!cursor.channels || new Set(cursor.channels.map(value => value.toLowerCase())).size !== cursor.channels.length) throw new Error("Курсор не содержит допустимый набор обнаруженных каналов.");
        channels = cursor.channels;
      } else if (cursor.channels) throw new Error("Курсор автоматического обнаружения не относится к настроенным каналам.");
      if (cursor.scope !== telegramScope(channels, query, target, automatic, transport) || cursor.index >= channels.length) throw new Error("Курсор не относится к выбранным каналам, целевому ЖК, транспорту и поиску.");
      index = cursor.index;
      before = cursor.before;
    }
  }
  return { channels, query, target, name, automatic, transport, scope: telegramScope(channels, query, target, automatic, transport), index, before };
}

async function discoverTelegramChannels(target: SourceTarget, context: ConnectorContext) {
  const name = projectSearchName(target.projectName ?? target.projectAliases?.[0] ?? "");
  const company = [...(target.developerNames ?? []), ...(target.companies ?? []).flatMap(value => value.names)][0]
    ?.replace(/^\s*(?:ТОО|АО|ЖШС|LLP|LLC|JSC)(?=\s|[«"'])\s*/iu, "").replace(/[«»"“”]/gu, "").trim();
  const quote = (value: string) => `"${value.replace(/["«»“”\r\n]/gu, " ").replace(/\s+/gu, " ").trim()}"`;
  const queries = [`site:t.me ${quote(name)}`, `site:t.me ${name}${company ? ` ${quote(company)}` : ""}`];
  const channels: string[] = [];
  const limitations = new Set(COVERAGE.limitations);
  let unavailable: DiscoveryResult["access"] | undefined;
  for (const query of [...new Set(queries)]) {
    const result = await publicWebSearchAdapter.discover({ query, target, domain: "t.me", limit: 40 }, { ...context, settings: { maxQueries: 1, maxLandingPages: 0 } });
    for (const limitation of result.coverage.limitations) limitations.add(limitation);
    if (result.access.status !== "available" && result.access.status !== "no_coverage") {
      unavailable ??= result.access;
      limitations.add(`Публичный поиск: ${result.access.status} — ${result.access.message}`);
    }
    for (const record of result.records) {
      try {
        const channel = publicChannelUrl(record.url).channel.toLowerCase();
        if (!channels.includes(channel)) channels.push(channel);
        if (channels.length === 5) break;
      } catch { /* Index URLs are untrusted candidates, not posts or redirect targets to follow. */ }
    }
    if (channels.length === 5 || context.signal?.aborted || result.access.status !== "available" && result.access.status !== "no_coverage") break;
  }
  return { channels, coverage: { ...COVERAGE, limitations: [...limitations] }, access: channels.length ? sourceAccess("available", "Найдены кандидаты публичных каналов; принадлежность публикаций еще не установлена.") :
    unavailable ?? sourceAccess("no_coverage", "Ограниченный публичный поиск не нашел допустимые каналы; отсутствие публикаций не установлено.") };
}

function postIdentity(post: TelegramPost, target: SourceTarget): SourceIdentityMatch {
  const identity = matchSourceTarget(post.text, target, post.url, "publication");
  return !post.text.trim() && post.media.some(media => media.type === "image") ? { ...identity, status: "ambiguous", subject: null,
    reasons: ["В превью есть изображение без извлеченного текста; принадлежность требует проверки самого медиа, а не строки поиска или имени канала."] } : identity;
}

/** Keep original offsets while excluding other explicitly named ЖК sections and unresolved identities. */
function postPublication(post: TelegramPost, target: SourceTarget | undefined, identity: SourceIdentityMatch | undefined): Record<string, unknown> {
  if (!target || identity?.status !== "matched" || identity.subject?.type !== "project") return {};
  const boundaries = [...new Set([0, ...[...post.text.matchAll(/(?<![\p{L}\p{N}])(?:МЖК|ЖК|жилой\s+комплекс)(?=\s|[«"“])/giu)].map(match => match.index), post.text.length])];
  let text = "";
  for (let index = 0; index + 1 < boundaries.length; index += 1) {
    const section = post.text.slice(boundaries[index], boundaries[index + 1]);
    const local = matchSourceTarget(section, target, post.url, "publication");
    text += local.status === "matched" && local.subject?.type === "project" ? section : section.replace(/[^\n]/g, "\uFFFC");
  }
  const facts = extractStructuredFacts({ text, sourceUrl: post.url });
  const dates = facts.dates.filter(date => /^(?:planned_completion|as_of|issued_at|signed_at)$/.test(date.kind));
  const participants = facts.participants.filter(participant => !participant.name || !/@|https?:|телефон|whatsapp|ИИН|IIN|ЖСН|(?:\+?\d[\s()-]*){10,}/iu.test(participant.name));
  const building = extractBuildingFacts({ text, sourceUrl: post.url });
  // A publication timestamp alone never turns a narrative or contact-only post into a public fact.
  const publication = publicFactualProjection({ sourceUrl: post.url, text, dates, participants, ...(building.length ? { fields: { building } } : {}) });
  const projection = publication.publicProjection as { provenance: unknown[] } | undefined;
  if (projection) projection.provenance.push(...building.map(fact => fact.provenance),
    ...participants.map(participant => ({ sourceUrl: participant.provenance.sourceUrl, locator: participant.provenance.locator })));
  return publication;
}

export const telegramPreviewAdapter: SourceAdapter = {
  id: "telegram-web", name: "Telegram, публичные превью или авторизованная история Telethon",
  capabilities: adapterCapabilities({ transports: ["html", "http", "import"], discovery: true, access: "public", coverage: COVERAGE.description,
    rights: { status: "permission_required", note: "Требуется применимое разрешение на автоматический сбор; право AI-использования и публичного показа учитывается отдельно." }, limitations: COVERAGE.limitations }),
  async discover(input: DiscoveryInput = {}, context?: ConnectorContext): Promise<DiscoveryResult> {
    if (!context?.permissions?.automatedCollection) return failedDiscovery(sourceAccess("permission_required", "Сбор Telegram не включен без подтвержденных прав.",
      { action: "Подтвердить применимое разрешение на сбор выбранных каналов. AI-использование включается отдельно." }), COVERAGE);
    try {
      const selection = telegramSelection(input, context);
      const sessionPresent = selection.transport !== "telethon" || !!process.env.TELEGRAM_SESSION_PATH &&
        await stat(process.env.TELEGRAM_SESSION_PATH).then(file => file.isFile() && (file.mode & 0o077) === 0).catch(() => false);
      if (selection.transport === "telethon" && (!process.env.TELEGRAM_API_ID || !process.env.TELEGRAM_API_HASH || !sessionPresent)) {
        return failedDiscovery(sourceAccess("needs_configuration", "Для Telethon нужны TELEGRAM_API_ID, TELEGRAM_API_HASH и существующий TELEGRAM_SESSION_PATH вне репозитория с правами 0600.",
          { action: "Оператор получает собственные API credentials на my.telegram.org и один раз запускает packages/connectors/telegram_collect.py --authorize в терминале; см. README." }), COVERAGE);
      }
      let coverage = COVERAGE;
      if (selection.automatic && !selection.channels.length) {
        if (!selection.target?.city || !selection.name) return failedDiscovery(sourceAccess("needs_configuration", "Для автоматического поиска нужен целевой ЖК с отличительным именем и городом либо явный публичный URL/канал."), coverage);
        const discovered = await discoverTelegramChannels(selection.target, context);
        coverage = discovered.coverage;
        if (!discovered.channels.length) return failedDiscovery(discovered.access, coverage);
        selection.channels = discovered.channels;
        selection.scope = telegramScope(selection.channels, selection.query, selection.target, true, selection.transport);
      }
      const channel = selection.channels[selection.index]!;
      if (selection.transport === "telethon") {
        const limit = Math.min(100, Math.max(1, Math.trunc(input.limit ?? 100)));
        const result = await collectTelegramHistory(channel, selection.query, selection.before, limit, context.signal);
        if (result.status !== "available") return failedDiscovery(sourceAccess(result.status, result.message), coverage);
        const records: SourceRecord[] = [];
        const seen = new Set<string>();
        for (const value of result.posts) {
          const post = telegramPostSchema.parse(value);
          if (post.channel.toLowerCase() !== channel.toLowerCase() || post.url !== `https://t.me/${post.channel}/${post.id}` ||
            seen.has(post.id) || selection.before && Number(post.id) >= Number(selection.before)) throw new Error("Telethon вернул неподтвержденную идентичность публикации или курсор.");
          seen.add(post.id);
          if (selection.target && postIdentity(post, selection.target).status === "unrelated") continue;
          const document = { body: Buffer.from(JSON.stringify({ format: "telethon-message-capture-1", post })), url: post.url, requestedUrl: post.url,
            contentType: "application/json", fetchedAt: result.fetchedAt, status: 200, headers: {} };
          records.push({ externalId: `${post.channel}/${post.id}`, url: post.url, title: post.text.slice(0, 120) || `Telegram ${post.channel} №${post.id}`, kind: "telegram_post",
            data: { post, target: selection.target, searchQuery: selection.query, channel: post.channel, automaticDiscovery: selection.automatic, telegramTransport: "telethon" }, document });
        }
        if (result.before && (selection.before && Number(result.before) >= Number(selection.before) || !seen.has(result.before))) throw new Error("Telethon вернул неподтвержденное продолжение.");
        const cursorChannels = selection.automatic ? { channels: selection.channels } : {};
        const continuation = result.before ? { index: selection.index, before: result.before } :
          selection.index + 1 < selection.channels.length ? { index: selection.index + 1 } : undefined;
        const nextCursor = continuation ? Buffer.from(JSON.stringify({ v: 1, scope: selection.scope, ...continuation, ...cursorChannels })).toString("base64url") : undefined;
        return { access: sourceAccess("available", result.message, { checkedAt: result.fetchedAt }), coverage,
          records: records.sort((a, b) => Number(a.externalId.split("/")[1]) - Number(b.externalId.split("/")[1])), ...(nextCursor ? { nextCursor } : {}) };
      }
      const url = new URL(`https://t.me/s/${channel}`);
      if (selection.query) url.searchParams.set("q", selection.query);
      if (selection.before) url.searchParams.set("before", selection.before);
      const result = await (context.http ?? defaultHttpClient).request(url.toString(), { allowedHosts: ["t.me"], acceptedMediaTypes: ["text/html"],
        limits: { maxBytes: 4 * 1024 * 1024, minIntervalMs: 2_000 }, signal: context.signal });
      if (result.access.status !== "available" || !result.document) return failedDiscovery(result.access.status === "available" ? sourceAccess("error", "Telegram не вернул документ публичного превью.") : result.access, coverage);
      const finalUrl = publicChannelUrl(result.document.url).url;
      if (finalUrl.pathname.toLowerCase() !== `/s/${channel.toLowerCase()}` || (finalUrl.searchParams.get("q") ?? "") !== selection.query ||
        (finalUrl.searchParams.get("before") ?? undefined) !== selection.before) {
        return failedDiscovery(sourceAccess("needs_user_action", "Telegram изменил выбранный канал, поиск или курсор; выдача не подтверждена."), coverage);
      }
      const $ = load(decodeText(result.document.body));
      if (selection.query && $(".tgme_header_search_form input[name='q']").attr("value") !== selection.query) {
        return failedDiscovery(sourceAccess("needs_user_action", "Telegram не подтвердил выбранную строку поиска в публичном превью."), coverage);
      }
      const records: SourceRecord[] = [];
      const seen = new Set<string>();
      $(".tgme_widget_message[data-post]").each((_index, node) => {
        const value = $(node).attr("data-post");
        const match = value?.match(/^([A-Za-z0-9_]+)\/(\d{1,12})$/);
        if (!match || match[1]!.toLowerCase() !== channel.toLowerCase() || seen.has(match[2]!) || selection.before && Number(match[2]) >= Number(selection.before)) return;
        const id = match[2]!;
        seen.add(id);
        const permalink = `https://t.me/${match[1]}/${id}`;
        const textNode = $(node).find(".tgme_widget_message_text");
        const text = extractHtml(`<main>${textNode.html() ?? ""}</main>`, permalink).text;
        const forwarded = $(node).find(".tgme_widget_message_forwarded_from a").first();
        let forwardUrl: string | null = null;
        try { if (forwarded.attr("href")) forwardUrl = canonicalUrl(validatePublicUrl(new URL(forwarded.attr("href")!, permalink).toString()).toString()); } catch { /* Optional public source link. */ }
        const destinations: string[] = [];
        textNode.find("a[href]").each((_linkIndex, link) => {
          try {
            const destination = validatePublicUrl(new URL($(link).attr("href")!, permalink).toString()).toString();
            if (!destinations.includes(destination) && destinations.length < 100) destinations.push(destination);
          } catch { /* tg:, mail:, local and malformed links are not destinations. */ }
        });
        const media: TelegramPost["media"] = [];
        $(node).find("a.tgme_widget_message_photo_wrap, video, audio, .tgme_widget_message_document").slice(0, 100).each((_mediaIndex, item) => {
          if (media.length >= 100) return false;
          const type = item.type === "tag" && item.name === "video" ? "video" : item.type === "tag" && item.name === "audio" ? "audio" : $(item).hasClass("tgme_widget_message_document") ? "document" : "image";
          const photo = $(item).find("img").first();
          const raw = (type === "image" ? bestImageSrcset(photo.attr("data-srcset") ?? photo.attr("srcset"), permalink)?.url ?? photo.attr("data-src") ?? photo.attr("src") : undefined) ??
            $(item).attr("src") ?? $(item).find("source[src]").first().attr("src") ?? $(item).attr("style")?.match(/background-image\s*:\s*url\(['"]?([^'")]+)['"]?\)/i)?.[1] ??
            (type === "document" ? $(item).attr("href") : undefined);
          let mediaUrl: string | null = null;
          try { if (raw) mediaUrl = validatePublicUrl(new URL(raw, permalink).toString()).toString(); } catch { /* No media download or fabricated URL. */ }
          media.push({ type, url: mediaUrl });
          if (type === "video") {
            const poster = createImageCandidate($(item).attr("poster"), permalink, { placement: "article", provenance: { sourceUrl: permalink, locator: "html:video:poster" } });
            if (poster && media.length < 100) media.push({ type: "image", url: poster.url });
          }
        });
        const post: TelegramPost = { id, channel: match[1]!, text, url: permalink, publishedAt: $(node).find("time[datetime]").first().attr("datetime") ?? null,
          author: $(node).find(".tgme_widget_message_from_author").first().text().trim() || null,
          channelName: $(node).find(".tgme_widget_message_author_name").first().text().trim() || null,
          forwardUrl, forwardName: forwarded.text().trim() || null, media, destinationUrls: destinations };
        if (selection.target && postIdentity(post, selection.target).status === "unrelated") return;
        records.push({ externalId: `${match[1]}/${id}`, url: permalink, title: text.slice(0, 120) || `Публикация ${match[1]} №${id}`, kind: "telegram_post",
          data: { post, target: selection.target, searchQuery: selection.query, channel: match[1], automaticDiscovery: selection.automatic }, document: result.document });
      });
      const emptyVerified = $(".tme_messages_no_posts, .tgme_messages_no_posts").length > 0 || /No posts found|Публикации не найдены/i.test($(".tgme_channel_history").text());
      if (!seen.size && !emptyVerified) return failedDiscovery(sourceAccess("needs_user_action", "Telegram не предоставил распознанные публикации или явное пустое состояние; история не считается пустой."), coverage);
      const limit = Math.min(100, Math.max(1, input.limit ?? 100));
      const sorted = records.sort((a, b) => Number(a.externalId.split("/")[1]) - Number(b.externalId.split("/")[1]));
      const selected = sorted.slice(-limit);
      let older: string | undefined;
      $("a.tme_messages_more[href], a[data-before][href]").each((_index, node) => {
        try {
          const link = new URL($(node).attr("href")!, url);
          const value = link.searchParams.get("before");
          if (link.origin === url.origin && link.pathname.toLowerCase() === url.pathname.toLowerCase() && (link.searchParams.get("q") ?? "") === selection.query &&
            value && /^\d{1,12}$/.test(value) && (!selection.before || Number(value) < Number(selection.before))) older = value;
        } catch { /* Invalid pagination link is not followed. */ }
      });
      if (selected.length < sorted.length) older = selected[0]!.externalId.split("/")[1]!;
      let nextCursor: string | undefined;
      const cursorChannels = selection.automatic ? { channels: selection.channels } : {};
      if (older && Number(older) > 1) nextCursor = Buffer.from(JSON.stringify({ v: 1, scope: selection.scope, index: selection.index, before: older, ...cursorChannels })).toString("base64url");
      else if (selection.index + 1 < selection.channels.length) nextCursor = Buffer.from(JSON.stringify({ v: 1, scope: selection.scope, index: selection.index + 1, ...cursorChannels })).toString("base64url");
      return { access: sourceAccess("available", selected.length ? "Публикации выбранного публичного превью прочитаны; принадлежность определяется по самим публикациям." :
        seen.size ? "Полученные публикации не относятся к целевому ЖК и исключены; отсутствие других публикаций и полнота истории не установлены." : "Telegram явно сообщил об отсутствии доступных публикаций в выбранном поиске; полнота истории не установлена.",
        { checkedAt: result.document.fetchedAt }), records: selected, coverage, ...(nextCursor ? { nextCursor } : {}) };
    } catch (error) { return failedDiscovery(sourceAccess("error", error instanceof Error ? error.message : "Ошибка публичного превью Telegram."), COVERAGE); }
  },
  async fetch(record: SourceRecord, context?: ConnectorContext): Promise<FetchResult> {
    if (!context?.permissions?.automatedCollection) return { access: sourceAccess("permission_required", "Для сбора Telegram не подтверждено разрешение."), record };
    if (record.document && record.data?.post) {
      try {
        const post = telegramPostSchema.parse(record.data.post);
        validatePublicUrl(record.document.url, ["t.me"]);
        if (`${post.channel}/${post.id}`.toLowerCase() !== record.externalId.toLowerCase() || post.url !== record.url) throw new Error("Публикация не совпадает с сохраненным идентификатором.");
        return { access: sourceAccess("available", record.data.telegramTransport === "telethon" ? "Публикация сохранена через авторизованный Telethon." : "Публикация сохранена из публичного превью.", { checkedAt: record.document.fetchedAt }), record, document: record.document, payload: post };
      } catch (error) { return { access: sourceAccess("error", error instanceof Error ? error.message : "Недопустимая публикация."), record }; }
    }
    const match = record.externalId.match(/^([A-Za-z0-9_]{5,32})\/(\d{1,12})$/);
    if (!match) return { access: sourceAccess("error", "Некорректный идентификатор публикации Telegram."), record };
    const result = await this.discover({ externalIds: { channel: match[1]! }, query: "", cursor: String(Number(match[2]) + 1), target: sourceTargetFromRecord(record) }, context);
    if (result.access.status !== "available") return { access: result.access, record };
    const found = result.records.find((candidate) => candidate.externalId.toLowerCase() === record.externalId.toLowerCase());
    return found ? this.fetch({ ...found, data: { ...record.data, ...found.data } }, context) : { access: sourceAccess("not_found", "Публикация недоступна в этом превью; удаление не установлено."), record };
  },
  async normalize(fetched: FetchResult, context?: ConnectorContext): Promise<NormalizedSourceRecord> {
    if (!context?.permissions?.automatedCollection || fetched.access.status !== "available" || !fetched.document || !fetched.record.data?.post) throw new Error("Telegram preview content is unavailable or not permitted");
    const post = telegramPostSchema.parse(fetched.record.data.post);
    if (`${post.channel}/${post.id}`.toLowerCase() !== fetched.record.externalId.toLowerCase() || post.url !== fetched.record.url) throw new Error("Telegram post identity does not match its capture");
    const extraction = extractHtml(`<main>${post.text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/\n/g, "<br>")}</main>`, post.url);
    const facts = extractStructuredFacts({ text: post.text, pages: extraction.pages, sourceUrl: post.url });
    const published = post.publishedAt ? parseSourceDate(post.publishedAt) : null;
    const semantic = { id: post.id, channel: post.channel, text: post.text, publishedAt: post.publishedAt, author: post.author,
      channelName: post.channelName, forwardUrl: post.forwardUrl, forwardName: post.forwardName, destinationUrls: post.destinationUrls, mediaTypes: post.media.map((media) => media.type) };
    const target = sourceTargetFromRecord(fetched.record);
    const identity = target ? postIdentity(post, target) : undefined;
    const telethon = fetched.record.data.telegramTransport === "telethon";
    const locator = telethon ? `telethon:message:${fetched.record.externalId}` : `html:[data-post='${fetched.record.externalId}']`;
    return { sourceId: "telegram-web", externalId: fetched.record.externalId, url: post.url, title: fetched.record.title ?? `Telegram ${post.channel} №${post.id}`,
      kind: "telegram_post", fetchedAt: fetched.document.fetchedAt, ...contentHashes(fetched.document.body, semantic), parserVersion: telethon ? "telegram-telethon-1" : "telegram-preview-3", text: post.text,
      pages: extraction.pages, extractionStatus: post.text ? "ready" : "partial", dates: [...facts.dates, ...(published ? [{ ...published, kind: "published_at", provenance: { sourceUrl: post.url, locator: telethon ? `${locator}:date` : "html:time[datetime]", quote: post.publishedAt! } }] : [])],
      participants: facts.participants, geometries: [], provenance: [{ sourceUrl: post.url, locator, quote: post.text }],
      imageCandidates: post.media.flatMap((media, index) => {
        if (media.type !== "image") return [];
        const candidate = createImageCandidate(media.url, post.url, { placement: "article",
          provenance: { sourceUrl: post.url, locator: `${locator}:media:${index}`, ...(media.url ? { quote: media.url } : {}) },
          ...(post.author ?? post.channelName ? { author: (post.author ?? post.channelName)! } : {}) });
        return candidate ? [candidate] : [];
      }),
      ...(identity ? { identity } : {}),
      metadata: { channel: post.channel, channelName: post.channelName, author: post.author, publishedAt: published?.value ?? null, sourceModifiedAt: null, destinationUrls: post.destinationUrls,
        target: target ?? null, searchQuery: fetched.record.data.searchQuery ?? null,
        telegramTransport: telethon ? "telethon" : "public", captureFormat: telethon ? "telethon-message-capture-1" : "html",
        forwardedFrom: post.forwardUrl || post.forwardName ? { url: post.forwardUrl, name: post.forwardName } : null,
        originalClaimKey: post.forwardUrl ?? post.url, contentFingerprint: sha256(post.text), media: post.media,
        automaticDiscovery: fetched.record.data.automaticDiscovery === true, sourceDomainStatus: "not_verified_official", indexSnippetsAreEvidence: false,
        ...postPublication(post, target, identity), rawPublicDisplay: false,
        aiUsePermitted: context.permissions.aiUse === true, publicDisplayPermitted: context.permissions.publicDisplay === true, fullHistory: false },
      warnings: [...COVERAGE.limitations, ...(!post.text ? ["Превью не содержит текста; содержание медиа не извлечено."] : []),
        ...(post.publishedAt && !published ? ["Исходная дата публикации сохранена, но не распознана; дата получения ее не заменяет."] : [])] };
  },
};
