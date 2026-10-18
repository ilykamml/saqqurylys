import { load } from "cheerio";
import { adapterCapabilities, defaultHttpClient, failedDiscovery, normalizeFetchedDocument, sourceAccess, sourceCoverage } from "../common.js";
import { cityAliases, matchSourceTarget, projectSearchName, sourceTargetFromRecord } from "../entity-match.js";
import { decodeText, extractHtml } from "../extraction.js";
import { parseSourceDate } from "../facts.js";
import { canonicalUrl, contentHashes, sha256 } from "../hash.js";
import { validatePublicUrl } from "../http.js";
import { extractNamedProjectParticipants } from "./project-page-facts.js";
import type { ConnectorContext, DiscoveryInput, FetchedDocument, HttpClient, HttpResult, SourceAdapter, SourceIdentityMatch, SourceRecord, SourceTarget } from "../types.js";

const ORIGIN = "https://www.gov.kz";
const HOSTS = ["www.gov.kz"];
const API = `${ORIGIN}/api/v1/public/content-manager/news`;
const OSKEMEN_PROJECTS = ["vko-gask", "vko-oskemen", "akimvko", "vko-tabigat"];
const DOCUMENT_TYPES = ["application/pdf", "text/html", "application/xhtml+xml", "text/plain", "text/csv", "application/msword",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document", "application/vnd.ms-excel",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", "application/rtf", "application/octet-stream"];
const coverage = sourceCoverage("Целевой поиск в ограниченных страницах новостей настроенных органов gov.kz, не по всему порталу.", [
  "Пустая выдача и историческая публикация не устанавливают наличие или отсутствие актуального разрешения.",
  "Упоминание названия ЖК или компании не подтверждает конкретный дом, очередь или строительное пятно.",
  "Анафорический «Адрес объекта» учитывается только в одном коротком абзаце с единственным явно названным ЖК, его городом и буквальным точным адресом; соседние объекты и адресные утверждения не объединяются.",
  "Продолжение обхода передается nextCursor; выдача органа может изменяться между запросами.",
  "Часть публикаций не содержит body в API; поиск использует доступные поля, а для совпавшей записи загружается оригинальная HTML-страница.",
  "Официальные вложения — отдельные кандидаты; ссылка из статьи не устанавливает их принадлежность дому или очереди. На статью действует maxAttachmentsPerPublication (по умолчанию 5), на ответ — общий limit.",
]);

interface Publication { id: string; title: string; body?: string; createdDate?: string; project: string; projectSlugs: string[]; slug?: string; hero?: string; externallyAttributed: boolean }
interface Position { project: number; page: number; offset: number; member: number }
interface Cursor extends Position { version: 2; scope: string }
function integer(value: unknown, fallback: number, maximum: number, name: string): number {
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1 || value > maximum) throw new Error(`${name}: ожидается целое число от 1 до ${maximum}.`);
  return value;
}

function projectsFor(input: DiscoveryInput, context?: ConnectorContext): string[] {
  const configured = context?.settings?.projectSlugs;
  if (configured !== undefined) {
    if (!Array.isArray(configured) || !configured.length || configured.length > 8 || !configured.every((value): value is string => typeof value === "string" && /^[a-z0-9][a-z0-9-]{0,79}$/.test(value))) {
      throw new Error("projectSlugs: ожидается от 1 до 8 идентификаторов органов gov.kz.");
    }
    return [...new Set(configured)];
  }
  const location = `${cityAliases(input.target?.city).join(" ")} ${input.region?.name ?? ""} ${input.region?.id ?? ""}`;
  return /Усть-Каменогор|Өскемен|Оскемен|Oskemen|Ust.Kamenogorsk|Восточно.Казахстан|Шығыс.Қазақстан/iu.test(location) ? OSKEMEN_PROJECTS : [];
}

function searchTarget(input: DiscoveryInput): SourceTarget | undefined {
  const raw = input.target ?? (input.query?.trim() ? { projectName: input.query.trim() } : undefined);
  if (!raw) return undefined;
  const target = sourceTargetFromRecord({ externalId: "query", url: ORIGIN, data: { target: raw } });
  if (!target) return undefined;
  if (target.projectName) target.projectAliases = [...new Set([...(target.projectAliases ?? []), projectSearchName(target.projectName)].filter(Boolean))];
  if (![target.projectName, ...(target.projectAliases ?? []), target.address, ...(target.bins ?? []), ...(target.developerNames ?? []), ...(target.companies ?? []).flatMap(company => [...company.names, ...company.bins])].some(Boolean)) return undefined;
  return target;
}

function readCursor(raw: string | undefined, scope: string, projects: number, pageSize: number): Position {
  if (!raw) return { project: 0, page: 1, offset: 0, member: 0 };
  if (raw.length > 2_048 || !/^[A-Za-z0-9_-]+$/.test(raw)) throw new Error("Некорректный курсор gov.kz.");
  const cursor = JSON.parse(Buffer.from(raw, "base64url").toString("utf8")) as Partial<Cursor>;
  if (!cursor || cursor.version !== 2 || cursor.scope !== scope || !Number.isSafeInteger(cursor.project) || cursor.project! < 0 || cursor.project! >= projects ||
    !Number.isSafeInteger(cursor.page) || cursor.page! < 1 || cursor.page! > 100_000 || !Number.isSafeInteger(cursor.offset) || cursor.offset! < 0 || cursor.offset! >= pageSize ||
    !Number.isSafeInteger(cursor.member) || cursor.member! < 0 || cursor.member! > 20) throw new Error("Курсор gov.kz не соответствует поиску.");
  return { project: cursor.project!, page: cursor.page!, offset: cursor.offset!, member: cursor.member! };
}

function cursorFor(position: Position, scope: string): string {
  return Buffer.from(JSON.stringify({ ...position, version: 2, scope })).toString("base64url");
}

/** This is the portal's public session initialization, not a CAPTCHA or a personal login. */
async function apiPage(url: string, http: HttpClient, context?: ConnectorContext): Promise<HttpResult> {
  // The live public frontend requires a fresh initialization for each requested API page.
  const handshake = await http.request(`${ORIGIN}/api/v1/public/_/c/k6`, { method: "POST", headers: { "content-type": "application/json" },
    allowedHosts: HOSTS, limits: { maxBytes: 64 * 1024, maxRedirects: 0 }, signal: context?.signal });
  if (handshake.access.status !== "available" || !handshake.document) return { access: handshake.access };
  if (handshake.document.status !== 204 || validatePublicUrl(handshake.document.url, HOSTS).origin !== ORIGIN) {
    return { access: sourceAccess("needs_user_action", "Публичная инициализация gov.kz не подтверждена; обход ограничений не выполняется.") };
  }
  const header = handshake.document.headers["set-cookie"] ?? "";
  const cookie = /(?:^|,\s*)_gk6=([^;,\s]+)/.exec(header)?.[1];
  if (!cookie || cookie.length > 4_096 || /[\u0000-\u0020\u007f]/u.test(cookie)) return { access: sourceAccess("needs_user_action", "gov.kz не выдал ожидаемую публичную сессию _gk6.") };
  // Only this cookie, only in memory, and only at the exact authenticated HTTPS origin.
  return http.request(url, { allowedHosts: HOSTS, acceptedMediaTypes: ["application/json"],
    authentication: { origin: ORIGIN, headers: { cookie: `_gk6=${cookie}` } },
    limits: { maxBytes: 16 * 1024 * 1024, maxRedirects: 0 }, signal: context?.signal });
}

function publication(value: unknown, project: string): Publication {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Некорректная запись новости gov.kz.");
  const row = value as Record<string, unknown>;
  // Cross-posted notices use one semicolon-delimited string, not a single owning project.
  const projectSlugs = typeof row.projects === "string" ? row.projects.split(";").map(slug => slug.trim()).filter(Boolean) : [];
  if (!(typeof row.id === "number" && Number.isSafeInteger(row.id) && row.id > 0 || typeof row.id === "string" && /^\d+$/.test(row.id)) ||
    typeof row.title !== "string" || !projectSlugs.includes(project) || projectSlugs.some(slug => !/^[a-z0-9][a-z0-9-]{0,79}$/.test(slug)) ||
    row.body != null && typeof row.body !== "string") throw new Error("Новость gov.kz не содержит ожидаемых id/title/body/projects.");
  const externallyAttributed = [row.author, row.authors, row.mass_media_catalog].some(value => {
    // The observed catalogue is a relation envelope: { items: [], content_type_slug: "spisok_smi_gosorgana" }.
    const entries = value !== null && typeof value === "object" && !Array.isArray(value) && "items" in value ? value.items : value;
    return typeof entries === "string" ? Boolean(entries.trim()) : Array.isArray(entries) ? entries.length > 0 :
      typeof entries === "number" ? entries > 0 : entries !== null && typeof entries === "object" && Object.keys(entries).length > 0;
  });
  return { id: String(row.id), title: row.title, project, projectSlugs, externallyAttributed, ...(typeof row.body === "string" && row.body.trim() ? { body: row.body } : {}),
    ...(typeof row.created_date === "string" ? { createdDate: row.created_date } : {}),
    ...(typeof row.slug === "string" ? { slug: row.slug } : {}), ...(typeof row.heropic === "string" ? { hero: row.heropic } : {}) };
}

function escapeAttribute(value: string): string { return value.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;"); }

function capturePublication(row: Publication, response: FetchedDocument, sourceBody: string): FetchedDocument {
  const body = load(sourceBody)("body").html() ?? sourceBody;
  let hero = "";
  if (row.hero) {
    try {
      const url = validatePublicUrl(new URL(row.hero, ORIGIN).toString(), HOSTS);
      if (url.protocol === "https:") hero = `<img src="${escapeAttribute(url.toString())}">`;
    } catch { /* An invalid optional image never replaces the article body. */ }
  }
  // The envelope contains only source fields. No explanatory prose becomes source evidence.
  const html = `<!doctype html><html><head><meta charset="utf-8"><title>${escapeAttribute(row.title)}</title></head><body><main>${body}${hero}</main></body></html>`;
  const url = `${ORIGIN}/memleket/entities/${row.project}/press/news/details/${row.id}?lang=ru`;
  return { body: new TextEncoder().encode(html), contentType: "text/html", url, requestedUrl: url,
    fetchedAt: response.fetchedAt, status: 200, headers: {} };
}

function publicationRecord(row: Publication, response: FetchedDocument, locator: string, target?: SourceTarget): SourceRecord {
  const document = row.body === undefined ? undefined : capturePublication(row, response, row.body);
  return { externalId: row.id, url: `${ORIGIN}/memleket/entities/${row.project}/press/news/details/${row.id}?lang=ru`,
    title: row.title, kind: "official_notice", document,
    data: { target, publication: { id: row.id, project: row.project, projectSlugs: row.projectSlugs, slug: row.slug ?? null, createdDate: row.createdDate ?? null,
      apiUrl: response.url, locator, bodyAvailable: row.body !== undefined,
      externallyAttributed: row.externallyAttributed || /(?:©|(?:^|[>\n])\s*(?:автор|источник|по материалам)\s*[:—-]|rel\s*=\s*["']author["']|itemprop\s*=\s*["']author["'])/iu.test(row.body ?? ""),
      representation: document ? "html-from-publication-body" : "original-html-required" } } };
}

function articleUrl(value: string): URL {
  const url = validatePublicUrl(value, HOSTS);
  if (url.origin !== ORIGIN || !/^\/(?:memleket\/entities|org)\/[a-z0-9-]+\/press\/news\/details\/\d+\/?$/.test(url.pathname)) throw new Error("Ожидается оригинальная страница публикации gov.kz.");
  return url;
}

function attachmentUrl(value: string): URL {
  const url = validatePublicUrl(value);
  if (url.protocol !== "https:" || !/(?:^|\.)gov\.kz$/.test(url.hostname) ||
    !/\.(?:pdf|docx?|xlsx?|rtf|txt|csv|html?)$/i.test(url.pathname)) throw new Error("Ожидается HTTPS-ссылка на официальный документ gov.kz поддерживаемого типа.");
  return url;
}

function officialAttachments(links: { url: string; text: string; locator: string }[], limit: number) {
  const documents: { url: string; text: string; locator: string }[] = [];
  const seen = new Set<string>();
  for (const link of links) {
    try {
      const url = canonicalUrl(attachmentUrl(link.url).toString());
      if (seen.has(url)) continue;
      seen.add(url);
      documents.push({ ...link, url });
      if (documents.length >= limit) break;
    } catch { /* A foreign host, image, or unsupported link is not an official document candidate. */ }
  }
  return documents;
}

/** An explicit house reference may inherit the sole named project's city inside one
 * source paragraph, never from a title, neighboring paragraph or a multi-object list.
 * Keep the literal address (including house suffix/separator) and original evidence.
 */
function referencedAddressEvidence(text: string, target: SourceTarget, url: string): SourceIdentityMatch["evidence"] {
  if (!target.city || !target.address) return [];
  const key = (value: string) => (value.normalize("NFKC").toLowerCase().replace(/ё/gu, "е").match(/[\p{L}\p{N}]+|[/-]/gu) ?? []).join(" ");
  const names = new Set([target.projectName, ...(target.projectAliases ?? [])].filter((name): name is string => Boolean(name)).map(name => key(projectSearchName(name))));
  const addressKey = key(target.address);
  const street = /(\p{L}+)[\s.,]*(?:(?:д(?:ом)?\.?)[\s.,]*)?\d/iu.exec(target.address)?.[1];
  const cityKeys = new Set(cityAliases(target.city).map(key));
  const nameTarget = { projectId: target.projectId, projectName: target.projectName, projectAliases: target.projectAliases, city: target.city };
  const addressTarget = { projectId: target.projectId, city: target.city, address: target.address };
  for (const block of text.matchAll(/[^\n]+(?:\n[^\n]+)*/gu)) {
    const paragraph = block[0];
    if (paragraph.length > 1_200) continue;
    const reference = /(?:^|[.!?]\s+)адрес\s+объекта\s*:\s*(.+?)\s*[.!?]?\s*$/iu.exec(paragraph);
    if (!reference || key(reference[1]!) !== addressKey) continue;
    const prefix = paragraph.slice(0, reference.index);
    const mentions = [...prefix.matchAll(/(?<!\p{L})(?:М?ЖК|жил(?:ой|ого|ому|ом|ым)\s+комплекс[\p{L}]*|residential\s+complex)(?!\p{L})/giu)];
    if (mentions.length !== 1) continue;
    const mention = mentions[0]!;
    const name = /^\s*[«"“]([^»"”\n]{2,100})[»"”]/u.exec(prefix.slice(mention.index + mention[0].length))?.[1];
    if (!name || !names.has(key(name))) continue;
    // A second address/location cannot become the antecedent of "объекта".
    if (/(?<!\p{L})(?:адрес[\p{L}]*|ул\.|улиц[\p{L}]*|пр\.|просп[\p{L}]*|пер\.|переул[\p{L}]*|шоссе|бульвар[\p{L}]*|бул\.|көш[\p{L}]*|даңғыл[\p{L}]*|street|avenue)(?!\p{L})/iu.test(prefix) ||
      street && key(prefix).split(" ").includes(key(street))) continue;
    const locations = [...prefix.matchAll(/(?<!\p{L})(?:в|В|из|Из|городе|города|селе|села|пос[её]лке|пос[её]лка|г\.)\s+([\p{Lu}][\p{L}]{2,}(?:-[\p{Lu}][\p{L}]+)*)/gu)];
    if (locations.some(location => !cityKeys.has(key(location[1]!)))) continue;
    const project = matchSourceTarget(prefix, nameTarget, url, "publication");
    if (project.status !== "matched" || project.subject?.type !== "project") continue;
    if (matchSourceTarget(paragraph, addressTarget, url, "record").status !== "matched") continue;
    return [{ sourceUrl: url, locator: `text:offset:${block.index}-${block.index + paragraph.length}`, quote: paragraph }];
  }
  return [];
}

function identityFor(text: string, target: SourceTarget, url: string): SourceIdentityMatch {
  const identity = matchSourceTarget(text, target, url, "publication");
  if (identity.status === "matched" && identity.subject?.type === "project" && target.address) {
    const addressMatch = matchSourceTarget(text, { projectId: target.projectId, city: target.city, address: target.address }, url, "publication");
    if (addressMatch.status !== "matched") {
      const reference = addressMatch.status === "ambiguous" ? referencedAddressEvidence(text, target, url) : [];
      if (reference.length) return { ...identity, evidence: [...identity.evidence, ...reference],
        reasons: [...identity.reasons, "Явный «Адрес объекта» относится к единственному названному ЖК и его городу в том же исходном абзаце."] };
      return { ...identity, status: "ambiguous", subject: null,
        reasons: [...identity.reasons, "Публикация не подтверждает точный адрес дома; название ЖК и город не определяют очередь или строительное пятно."] };
    }
  }
  return identity;
}

/** A one-word legal name can also be ordinary prose. Only discovery is narrowed:
 * casing, quotation or company context keeps the mention a candidate, never a confirmation.
 */
function discoveryTarget(text: string, target: SourceTarget): SourceTarget {
  const searchableName = (name: string) => {
    const bare = name.replace(/^\s*(?:ТОО|АО|ЖШС|LLP|LLC|JSC)(?=\s|[«"'])\s*/iu, "").replace(/[«»"'“”„]/gu, "").trim();
    if (!/^\p{L}+$/u.test(bare)) return true;
    const pattern = new RegExp(`(?<![\\p{L}\\p{N}])${bare}(?![\\p{L}\\p{N}])`, "giu");
    for (const mention of text.matchAll(pattern)) {
      if (/\p{Lu}/u.test(mention[0])) return true;
      const before = text.slice(Math.max(0, mention.index - 100), mention.index);
      const after = text.slice(mention.index + mention[0].length, mention.index + mention[0].length + 100);
      if (/[«"'“„]\s*$/u.test(before) || /^\s*[»"'”]/u.test(after) ||
        /(?:ТОО|АО|ЖШС|LLP|LLC|JSC|компани[\p{L}]*|застройщик[\p{L}]*|подрядчик[\p{L}]*|девелопер[\p{L}]*)\s*[:—-]?\s*$/iu.test(before) ||
        /^\s*[-—,:]\s*(?:компани[\p{L}]*|застройщик[\p{L}]*|подрядчик[\p{L}]*|девелопер[\p{L}]*)(?!\p{L})/iu.test(after)) return true;
    }
    return false;
  };
  return { ...target, developerNames: target.developerNames?.filter(searchableName),
    companies: target.companies?.map(company => ({ ...company, names: company.names.filter(searchableName) })) };
}

export const govPublicationsAdapter: SourceAdapter = {
  id: "gov-publications", name: "Официальные публикации органов gov.kz",
  capabilities: adapterCapabilities({ transports: ["http", "json", "html", "pdf"], discovery: true, access: "public", coverage: coverage.description,
    rights: { status: "official_documents", note: "Сохраняются оригиналы официальных публикаций с датами и ссылками; права на вложенные изображения проверяются отдельно." }, limitations: coverage.limitations }),
  async discover(input = {}, context) {
    const records: SourceRecord[] = [];
    let continuation: string | undefined;
    try {
      const projects = projectsFor(input, context);
      const target = searchTarget(input);
      if (!projects.length || !target) return failedDiscovery(sourceAccess("needs_configuration", "Укажите название ЖК, компанию или адрес и projectSlugs нужных органов (для Өскемена органы выбираются по городу)."), coverage);
      const pageSize = integer(context?.settings?.pageSize, 100, 100, "pageSize");
      const maxPages = integer(context?.settings?.maxPagesPerRun, 4, 10, "maxPagesPerRun");
      const limit = integer(input.limit, 25, 100, "limit");
      const maxAttachments = integer(context?.settings?.maxAttachmentsPerPublication, 5, 20, "maxAttachmentsPerPublication");
      const seenDocuments = new Set<string>();
      const scope = sha256(JSON.stringify({ projects, pageSize, maxAttachments, target }));
      let position = readCursor(input.cursor, scope, projects.length, pageSize);
      for (let count = 0; count < maxPages && position.project < projects.length; count += 1) {
        continuation = cursorFor(position, scope);
        const project = projects[position.project]!;
        const url = new URL(API);
        url.search = new URLSearchParams({ projects: project, lang: "ru", size: String(pageSize), page: String(position.page), "sort-by": "created_date:DESC" }).toString();
        const result = await apiPage(url.toString(), context?.http ?? defaultHttpClient, context);
        if (result.access.status !== "available" || !result.document) return { access: result.access, records, nextCursor: continuation, coverage };
        const payload: unknown = JSON.parse(decodeText(result.document.body));
        if (!Array.isArray(payload) || payload.length > pageSize) throw new Error("gov.kz вернул неожиданную форму страницы новостей.");
        if (position.offset > payload.length) throw new Error("Страница gov.kz изменилась; начните поиск без курсора.");
        let index = position.offset;
        let nextMember = 0;
        for (; index < payload.length; index += 1) {
          continuation = cursorFor({ ...position, offset: index, member: index === position.offset ? position.member : 0 }, scope);
          const row = publication(payload[index], project);
          const url = `${ORIGIN}/memleket/entities/${row.project}/press/news/details/${row.id}?lang=ru`;
          const extracted = row.body === undefined ? undefined : extractHtml(row.body, url);
          const text = `${row.title}\n\n${extracted?.text ?? ""}`;
          const candidate = matchSourceTarget(text, discoveryTarget(text, target), url, "publication");
          if (candidate.status === "unrelated" || !candidate.evidence.length) continue;
          const article = publicationRecord(row, result.document, `json:$[${index}]`, target);
          const documents = officialAttachments(extracted?.links ?? [], maxAttachments);
          const members: SourceRecord[] = [article, ...documents.map(link => ({ externalId: `attachment:${sha256(link.url)}`, url: link.url,
            title: link.text || undefined, kind: "document" as const, data: { target, attachment: { sourceUrl: url, parentExternalId: row.id,
              url: link.url, locator: link.locator, quote: link.text, relationship: "linked_document_candidate" } } }))];
          for (let member = index === position.offset ? position.member : 0; member < members.length; member += 1) {
            const selected = members[member]!;
            if (selected.kind === "document") {
              if (seenDocuments.has(selected.url)) continue;
              seenDocuments.add(selected.url);
            }
            records.push(selected);
            if (records.length >= limit) {
              if (member + 1 < members.length) nextMember = member + 1;
              else index += 1;
              break;
            }
          }
          if (records.length >= limit) break;
        }
        position = index < payload.length ? { ...position, offset: index, member: nextMember } : payload.length < pageSize ?
          { project: position.project + 1, page: 1, offset: 0, member: 0 } : { project: position.project, page: position.page + 1, offset: 0, member: 0 };
        continuation = position.project < projects.length ? cursorFor(position, scope) : undefined;
        if (records.length >= limit) break;
      }
      return { access: sourceAccess("available", records.length ? "Найдены публикации органов с упоминанием целевого объекта или компании." : "В просмотренных страницах совпадений нет; правовой статус объекта не установлен."),
        records, coverage, ...(continuation ? { nextCursor: continuation } : {}) };
    } catch (error) {
      return { access: sourceAccess("error", error instanceof Error ? error.message : "Ошибка поиска публикаций gov.kz."), records, coverage,
        ...(continuation ? { nextCursor: continuation } : {}) };
    }
  },
  async fetch(record, context) {
    try {
      if (record.kind === "document") {
        const raw = record.data?.attachment;
        if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("Документ не содержит привязки к исходной публикации.");
        const link = raw as Record<string, unknown>;
        if (typeof link.sourceUrl !== "string" || typeof link.url !== "string" || typeof link.locator !== "string") throw new Error("Документ не содержит исходной ссылки и provenance.");
        articleUrl(link.sourceUrl);
        const url = attachmentUrl(record.url);
        if (canonicalUrl(link.url) !== canonicalUrl(url.toString())) throw new Error("Документ не соответствует ссылке исходной публикации.");
        const result = await (context?.http ?? defaultHttpClient).request(url.toString(), { allowedHosts: [url.hostname],
          acceptedMediaTypes: DOCUMENT_TYPES, limits: { maxBytes: 16 * 1024 * 1024 }, signal: context?.signal });
        if (!result.document) return { access: result.access, record };
        const final = validatePublicUrl(result.document.url, [url.hostname]);
        if (final.protocol !== "https:") throw new Error("Документ перенаправлен за пределы HTTPS.");
        const disposition = result.document.headers["content-disposition"];
        const headers: Record<string, string> = disposition ? { "content-disposition": disposition } : {};
        return { access: result.access, record, document: { ...result.document, headers } };
      }
      const url = articleUrl(record.url);
      if (record.document) {
        const captured = articleUrl(record.document.url);
        if (captured.pathname.replace(/^\/org\//, "/memleket/entities/") !== url.pathname.replace(/^\/org\//, "/memleket/entities/") || !record.document.contentType.includes("html")) throw new Error("Захваченный документ не соответствует выбранной публикации.");
        return { access: sourceAccess("available", "Текст публикации получен при обнаружении.", { checkedAt: record.document.fetchedAt }), record,
          document: { ...record.document, headers: {} } };
      }
      const result = await (context?.http ?? defaultHttpClient).request(url.toString(), { allowedHosts: HOSTS, acceptedMediaTypes: ["text/html", "application/xhtml+xml"], signal: context?.signal });
      if (result.document) {
        const final = articleUrl(result.document.url);
        if (final.pathname.replace(/^\/org\//, "/memleket/entities/") !== url.pathname.replace(/^\/org\//, "/memleket/entities/")) throw new Error("Перенаправление gov.kz ведет к другой публикации.");
        // Scheduled refreshes carry an ID and URL, not discovery-time publication metadata.
        // Preserve real HTML and recover the same article's date and attribution by exact ID.
        const originalText = extractHtml(decodeText(result.document.body), final.toString()).text.trim();
        if (!record.data?.publication || !originalText) {
          const parts = /^\/(?:memleket\/entities|org)\/([a-z0-9-]+)\/press\/news\/details\/(\d+)\/?$/.exec(final.pathname)!;
          const project = parts[1]!;
          const id = parts[2]!;
          if (record.externalId !== id) throw new Error("ID записи не соответствует публикации gov.kz.");
          const pageSize = integer(context?.settings?.pageSize, 100, 100, "pageSize");
          const maxPages = integer(context?.settings?.maxPagesPerRun, 4, 10, "maxPagesPerRun");
          for (let page = 0; page <= maxPages; page++) {
            const apiUrl = new URL(API);
            // The list endpoint accepts native eq filters; /news/{id} returns an
            // empty object. Only an ignored filter warrants the old bounded scan.
            apiUrl.search = new URLSearchParams({ projects: project, lang: "ru", size: page === 0 ? "1" : String(pageSize), page: String(Math.max(1, page)) }).toString();
            apiUrl.searchParams.set(page === 0 ? "id" : "sort-by", page === 0 ? `eq:${id}` : "created_date:DESC");
            const response = await apiPage(apiUrl.toString(), context?.http ?? defaultHttpClient, context);
            if (response.access.status !== "available" || !response.document) {
              // An unavailable metadata lookup cannot discard the readable, exact
              // article already acquired from its verified publication URL.
              if (originalText) return { access: result.access,
                record: { ...record, data: { ...record.data, publicationMetadataAccess: response.access } },
                document: { ...result.document, headers: {} } };
              return { access: response.access, record };
            }
            const payload: unknown = JSON.parse(decodeText(response.document.body));
            if (!Array.isArray(payload)) throw new Error("API gov.kz не вернул ожидаемый список публикаций.");
            const index = payload.findIndex(value => publication(value, project).id === id);
            if (index >= 0) {
              const refreshed = publicationRecord(publication(payload[index], project), response.document, `json:$[${index}]`, sourceTargetFromRecord(record));
              const document = originalText ? { ...result.document, headers: {} } : refreshed.document;
              if (!document) return { access: sourceAccess("unavailable", "API не предоставил текст выбранной публикации; пустая оболочка не сохранена."), record };
              const metadata = refreshed.data?.publication;
              if (originalText && metadata && typeof metadata === "object" && !Array.isArray(metadata)) (metadata as Record<string, unknown>).representation = "original-html-with-publication-metadata";
              return { access: response.access, record: { ...record, ...refreshed, data: { ...record.data, ...refreshed.data } }, document };
            }
            if (payload.length === 0 || page > 0 && payload.length < pageSize) break;
          }
          const metadataAccess = sourceAccess("no_coverage", "Точный запрос не вернул выбранную публикацию органа; её отсутствие на портале не установлено.");
          return originalText ? { access: result.access,
            record: { ...record, data: { ...record.data, publicationMetadataAccess: metadataAccess } },
            document: { ...result.document, headers: {} } } : { access: metadataAccess, record };
        }
        return { access: result.access, record, document: { ...result.document, headers: {} } };
      }
      return { access: result.access, record };
    } catch (error) { return { access: sourceAccess("error", error instanceof Error ? error.message : "Ошибка загрузки публикации gov.kz."), record }; }
  },
  async normalize(fetched, context) {
    const isAttachment = fetched.record.kind === "document";
    const normalized = await normalizeFetchedDocument("gov-publications", fetched, isAttachment ? "document" : "official_notice", context);
    const raw = fetched.record.data?.publication;
    const publication = raw && typeof raw === "object" && !Array.isArray(raw) ? raw as Record<string, unknown> : undefined;
    if (fetched.record.data?.publicationMetadataAccess) normalized.warnings.push("Метаданные API публикации недоступны; сохранены сведения полученной страницы без подстановки даты.");
    const evidenceUrl = typeof publication?.apiUrl === "string" ? validatePublicUrl(publication.apiUrl, HOSTS).toString() : fetched.record.url;
    const date = typeof publication?.createdDate === "string" ? parseSourceDate(publication.createdDate) : null;
    const htmlSource = fetched.document!.contentType.includes("html") ? decodeText(fetched.document!.body) : undefined;
    if (!isAttachment) {
      // Explicit source datelines precede the API field; narrative publication events never become this article's date.
      if (date && !normalized.dates.some(entry => entry.kind === "published_at")) normalized.dates.unshift({ ...date, kind: "published_at", provenance: { sourceUrl: evidenceUrl,
        locator: `${String(publication?.locator ?? "json:news")}.created_date`, quote: String(publication?.createdDate) } });
      if (!normalized.dates.some(entry => entry.kind === "published_at")) normalized.warnings.push("Источник не предоставил распознанную дату публикации; даты событий не подставляются вместо нее.");
    }
    const maxAttachments = integer(context?.settings?.maxAttachmentsPerPublication, 5, 20, "maxAttachmentsPerPublication");
    const documents = officialAttachments(htmlSource === undefined ? [] : extractHtml(htmlSource, fetched.document!.url).links, maxAttachments)
      .map(link => ({ ...link, provenance: { sourceUrl: fetched.record.url, locator: link.locator, quote: link.text } }));
    const target = sourceTargetFromRecord(fetched.record);
    if (target) normalized.identity = identityFor(isAttachment ? normalized.text : `${normalized.title}\n\n${normalized.text}`, target, normalized.url);
    const projectMatched = normalized.identity?.status === "matched" && normalized.identity.subject?.type === "project";
    const namedParticipants = target && htmlSource !== undefined ? extractNamedProjectParticipants({
      html: htmlSource, sourceUrl: normalized.url, target, identity: normalized.identity,
    }) : projectMatched ? normalized.participants.flatMap(participant => participant.name && participant.provenance.quote &&
      !/персональн[\p{L}]*\s+данн|конфиденциальност|privacy/iu.test(participant.provenance.quote) &&
      normalized.identity!.evidence.some(entry => entry.quote?.includes(participant.provenance.quote!)) ?
        [{ ...participant, provenance: { ...participant.provenance, quote: participant.name } }] : []) : [];
    if (target) {
      if (projectMatched) normalized.participants = namedParticipants;
      else if (normalized.identity?.status === "matched" && normalized.identity.subject?.type === "company") {
        const companyId = normalized.identity.subject.id;
        const bins = new Set([...(target.companies ?? []).filter(company => company.id === companyId).flatMap(company => company.bins),
          ...(target.companyId === companyId ? target.bins ?? [] : [])]);
        normalized.participants = normalized.participants.filter(participant => participant.bin && bins.has(participant.bin)).map(participant => ({ ...participant, role: "mentioned" }));
      } else normalized.participants = [];
    }
    if (publication?.bodyAvailable !== false && publication) normalized.provenance.push({ sourceUrl: evidenceUrl, locator: `${String(publication.locator ?? "json:news")}.body` });
    if (publication?.bodyAvailable === false) normalized.warnings.push("API предоставил заголовок без body; текст получен с оригинальной HTML-страницы публикации, а не из отсутствующего поля.");
    const rawAttachment = fetched.record.data?.attachment;
    const attachment = rawAttachment && typeof rawAttachment === "object" && !Array.isArray(rawAttachment) ? rawAttachment as Record<string, unknown> : undefined;
    if (attachment && typeof attachment.sourceUrl === "string" && typeof attachment.locator === "string") {
      articleUrl(attachment.sourceUrl);
      normalized.provenance.push({ sourceUrl: attachment.sourceUrl, locator: attachment.locator,
        ...(typeof attachment.quote === "string" ? { quote: attachment.quote } : {}) });
    }
    normalized.imageCandidates = normalized.imageCandidates?.map(image => ({ ...image, placement: "article" }));
    normalized.parserVersion += "/gov-publications-5";
    normalized.metadata = { ...normalized.metadata, publication: publication ?? null, attachment: attachment ?? null, documents, target: target ?? null, namedParticipants,
      aiUsePermitted: context?.permissions?.aiUse === true, publicDisplayPermitted: false, rawPublicDisplay: false, publicFactsPermitted: false };
    const sourceMetadata = normalized.metadata.htmlMetadata as Record<string, unknown> | undefined;
    const informationalNotice = !isAttachment && publication?.bodyAvailable === true && publication.externallyAttributed === false &&
      OSKEMEN_PROJECTS.includes(String(publication.project)) && Array.isArray(publication.projectSlugs) && publication.projectSlugs.length === 1 &&
      normalized.extractionStatus === "ready" && Boolean(normalized.text.trim()) &&
      /(?:Управлени[ея]|государственн[\p{L}\s-]{0,80}контрол|местн[\p{L}\s]{0,30}исполнительн[\p{L}\s]{0,30}орган|акимат|local\s+executive\s+bod(?:y|ies)|state[\p{L}\s-]{0,80}control|әкімдік|мемлекеттік[\p{L}\s-]{0,80}бақылау|басқарма)/iu.test(normalized.text) &&
      /(?:мониторинг|административн[\p{L}\s]{0,60}ответственност|уведомля|информиру|сообща|общественн[\p{L}\s]{0,20}(?:слушан|обсужден)|we\s+inform|administrative\s+(?:responsibility|liability)|public\s+(?:hearing|discussion)|хабарлай|әкімшілік[\p{L}\s]{0,60}жауапкершілік)/iu.test(normalized.text) &&
      !sourceMetadata?.author && !/(?:©|copyright|(?:^|\n)\s*(?:автор|источник|по материалам|author|source|дереккөз)\s*[:—-]|корреспондент|интервью|correspondent|interview)/iu.test(normalized.text);
    if (informationalNotice) {
      const basis = `${normalized.url} — официальное информационное сообщение выбранного государственного органа о событиях и фактах; только текстовая производная, без HTML, изображений и прав на вложения. Закон РК об авторском праве, статья 8(4): https://adilet.zan.kz/rus/docs/Z960000006_`;
      normalized.metadata.publicFactsPermitted = true;
      normalized.metadata.publicFactsBasis = basis;
      normalized.metadata.publicProjection = { kind: "facts", text: normalized.text, basis, sourceUrl: normalized.url, provenance: normalized.provenance };
    }
    normalized.warnings.push(...coverage.limitations);
    Object.assign(normalized, contentHashes(fetched.document!.body, { text: normalized.text, dates: normalized.dates, participants: normalized.participants, namedParticipants },
      { title: normalized.title, text: normalized.text, dates: normalized.dates.map(({ kind, value, precision }) => ({ kind, value, precision })), documents: documents.map(({ url }) => url) }));
    return normalized;
  },
};
