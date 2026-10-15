import { load } from "cheerio";
import { z } from "zod";
import { adapterCapabilities, defaultHttpClient, failedDiscovery, sourceAccess, sourceCoverage } from "../common.js";
import { decodeText, extractHtml } from "../extraction.js";
import { canonicalUrl, contentHashes, sha256 } from "../hash.js";
import { extractStructuredFacts, parseSourceDate } from "../facts.js";
import type { ConnectorContext, DiscoveryInput, DiscoveryResult, FetchResult, NormalizedSourceRecord, SourceAdapter, SourceRecord } from "../types.js";

const COVERAGE = sourceCoverage("Доступные публикации только явно выбранного публичного канала Telegram.", [
  "Превью не подтверждает полноту истории канала, редактирований, поиска или медиа.",
  "Публичный просмотр не является правом использовать сообщения для обучения или работы ИИ.",
  "Bot API не предоставляет произвольную чужую историю.",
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
  media: { type: string; url: string | null }[];
}

const telegramPostSchema: z.ZodType<TelegramPost> = z.object({
  id: z.string().regex(/^\d{1,12}$/), channel: z.string().regex(/^[A-Za-z0-9_]{5,32}$/),
  text: z.string().max(200_000), url: z.string().regex(/^https:\/\/t\.me\/[A-Za-z0-9_]+\/\d+$/),
  publishedAt: z.string().nullable(), author: z.string().nullable(), forwardUrl: z.string().nullable(), forwardName: z.string().nullable(),
  media: z.array(z.object({ type: z.string(), url: z.string().nullable() })).max(100),
});

export const telegramPreviewAdapter: SourceAdapter = {
  id: "telegram-web", name: "Telegram, публичные превью выбранного канала",
  capabilities: adapterCapabilities({ transports: ["html", "http", "import"], discovery: true, access: "public", coverage: COVERAGE.description,
    rights: { status: "permission_required", note: "Требуется применимое разрешение на автоматический сбор; право AI-использования и публичного показа учитывается отдельно." }, limitations: COVERAGE.limitations }),
  async discover(input: DiscoveryInput = {}, context?: ConnectorContext): Promise<DiscoveryResult> {
    if (!context?.permissions?.automatedCollection) return failedDiscovery(sourceAccess("permission_required", "Сбор Telegram не включен без подтвержденных прав.",
      { action: "Подтвердить применимое разрешение на сбор выбранного канала. AI-использование включается отдельно." }), COVERAGE);
    if (input.query) return failedDiscovery(sourceAccess("unsupported", "Полный целевой поиск Telegram этим адаптером не подтвержден; укажите канал."), COVERAGE);
    const ids = { ...input.region?.externalIds, ...input.externalIds };
    const channel = String(ids.channel ?? input.url?.match(/^https:\/\/t\.me\/(?:s\/)?([A-Za-z0-9_]+)(?:[/?#]|$)/)?.[1] ?? "");
    if (!/^[A-Za-z0-9_]{5,32}$/.test(channel)) return failedDiscovery(sourceAccess("needs_configuration", "Нужен публичный канал в externalIds.channel или URL t.me/s/канал."), COVERAGE);
    if (input.cursor && !/^\d{1,12}$/.test(input.cursor)) return failedDiscovery(sourceAccess("error", "Некорректный курсор before Telegram."), COVERAGE);
    const url = new URL(`https://t.me/s/${channel}`);
    if (input.cursor) url.searchParams.set("before", input.cursor);
    const result = await (context.http ?? defaultHttpClient).request(url.toString(), { allowedHosts: ["t.me"], acceptedMediaTypes: ["text/html"],
      limits: { maxBytes: 4 * 1024 * 1024, minIntervalMs: 2_000 }, signal: context.signal });
    if (result.access.status !== "available" || !result.document) return failedDiscovery(result.access, COVERAGE);
    const $ = load(decodeText(result.document.body));
    const records: SourceRecord[] = [];
    let lowest: number | undefined;
    $(".tgme_widget_message[data-post]").each((_index, node) => {
      const value = $(node).attr("data-post");
      const match = value?.match(/^([A-Za-z0-9_]+)\/(\d+)$/);
      if (!match || match[1]!.toLowerCase() !== channel.toLowerCase()) return;
      const id = match[2]!;
      lowest = Math.min(lowest ?? Infinity, Number(id));
      const permalink = `https://t.me/${match[1]}/${id}`;
      const html = $(node).find(".tgme_widget_message_text").html() ?? "";
      const text = extractHtml(`<main>${html}</main>`, permalink).text;
      const forwarded = $(node).find(".tgme_widget_message_forwarded_from a").first();
      let forwardUrl: string | null = null;
      try { const candidate = new URL(forwarded.attr("href") ?? "", permalink); if (["http:", "https:"].includes(candidate.protocol) && forwarded.attr("href")) forwardUrl = canonicalUrl(candidate.toString()); } catch { /* Optional metadata. */ }
      const media: TelegramPost["media"] = [];
      $(node).find("a.tgme_widget_message_photo_wrap, video, audio, .tgme_widget_message_document").each((_mediaIndex, item) => {
        const type = item.type === "tag" && item.name === "video" ? "video" : item.type === "tag" && item.name === "audio" ? "audio" : $(item).hasClass("tgme_widget_message_document") ? "document" : "image";
        media.push({ type, url: $(item).attr("src") ?? null });
      });
      const post: TelegramPost = { id, channel: match[1]!, text, url: permalink, publishedAt: $(node).find("time[datetime]").first().attr("datetime") ?? null,
        author: $(node).find(".tgme_widget_message_author_name").first().text().trim() || null,
        forwardUrl, forwardName: forwarded.text().trim() || null, media };
      records.push({ externalId: `${match[1]}/${id}`, url: permalink, title: text.slice(0, 120) || `Публикация ${match[1]} №${id}`, kind: "telegram_post",
        data: { post }, document: result.document });
    });
    if (!$(".tgme_channel_info, .tgme_page_title, .tgme_widget_message").length) {
      return failedDiscovery(sourceAccess("needs_user_action", "Получена страница Telegram без распознанного публичного превью; проверьте доступ к каналу."), COVERAGE);
    }
    const limit = Math.min(100, Math.max(1, input.limit ?? 100));
    const pageRecords = records.sort((a, b) => Number(a.externalId.split("/")[1]) - Number(b.externalId.split("/")[1]));
    // Take the newest records first; before resumes immediately below the oldest returned post.
    const selected = pageRecords.slice(-limit);
    const next = selected.length ? Math.min(...selected.map((record) => Number(record.externalId.split("/")[1]))) : lowest;
    return { access: result.access, records: selected, coverage: COVERAGE,
      ...(next && next > 1 && (!input.cursor || next < Number(input.cursor)) ? { nextCursor: String(next) } : {}) };
  },
  async fetch(record: SourceRecord, context?: ConnectorContext): Promise<FetchResult> {
    if (!context?.permissions?.automatedCollection) return { access: sourceAccess("permission_required", "Для сбора Telegram не подтверждено разрешение."), record };
    if (record.document && record.data?.post) return { access: sourceAccess("available", "Публикация получена из публичного превью.", { checkedAt: record.document.fetchedAt }), record, document: record.document, payload: record.data.post };
    const match = record.externalId.match(/^([A-Za-z0-9_]{5,32})\/(\d{1,12})$/);
    if (!match) return { access: sourceAccess("error", "Некорректный идентификатор публикации Telegram."), record };
    const result = await this.discover({ externalIds: { channel: match[1]! }, cursor: String(Number(match[2]) + 1) }, context);
    if (result.access.status !== "available") return { access: result.access, record };
    const found = result.records.find((candidate) => candidate.externalId.toLowerCase() === record.externalId.toLowerCase());
    return found ? this.fetch(found, context) : { access: sourceAccess("not_found", "Публикация не доступна в этом превью; удаление не установлено."), record };
  },
  async normalize(fetched: FetchResult, context?: ConnectorContext): Promise<NormalizedSourceRecord> {
    if (fetched.access.status !== "available" || !fetched.document || !fetched.record.data?.post) throw new Error("Telegram preview content is unavailable");
    const post = telegramPostSchema.parse(fetched.record.data.post);
    const extraction = extractHtml(`<main>${post.text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/\n/g, "<br>")}</main>`, post.url);
    const facts = extractStructuredFacts({ text: post.text, pages: extraction.pages, sourceUrl: post.url });
    const published = post.publishedAt ? parseSourceDate(post.publishedAt) : null;
    const semantic = { id: post.id, channel: post.channel, text: post.text, publishedAt: published?.value ?? null, author: post.author,
      forwardUrl: post.forwardUrl, forwardName: post.forwardName, mediaTypes: post.media.map((media) => media.type) };
    return { sourceId: "telegram-web", externalId: fetched.record.externalId, url: post.url, title: fetched.record.title ?? `Telegram ${post.channel} №${post.id}`,
      kind: "telegram_post", fetchedAt: fetched.document.fetchedAt, ...contentHashes(fetched.document.body, semantic), parserVersion: "telegram-preview-1", text: post.text,
      pages: extraction.pages, extractionStatus: post.text ? "ready" : "partial", dates: [...facts.dates, ...(published ? [{ ...published, kind: "published_at", provenance: { sourceUrl: post.url, locator: "html:time[datetime]", quote: post.publishedAt! } }] : [])],
      participants: facts.participants, geometries: [], provenance: [{ sourceUrl: post.url, locator: `html:[data-post='${fetched.record.externalId}']`, quote: post.text }],
      metadata: { channel: post.channel, author: post.author, publishedAt: published?.value ?? null, sourceModifiedAt: null,
        forwardedFrom: post.forwardUrl ? { url: post.forwardUrl, name: post.forwardName } : null,
        originalClaimKey: post.forwardUrl ?? post.url, contentFingerprint: sha256(post.text), media: post.media,
        aiUsePermitted: context?.permissions?.aiUse === true, publicDisplayPermitted: context?.permissions?.publicDisplay === true, fullHistory: false },
      warnings: [...COVERAGE.limitations, ...(!post.text ? ["Превью не содержит текста; содержание медиа не извлечено."] : [])] };
  },
};
