import { load } from "cheerio";
import { z } from "zod";
import { adapterCapabilities, defaultHttpClient, failedDiscovery, normalizeFetchedDocument, sourceAccess, sourceCoverage } from "../common.js";
import { matchSourceTarget, sourceTargetFromRecord } from "../entity-match.js";
import { decodeText, extractHtml } from "../extraction.js";
import { parseSourceDate } from "../facts.js";
import { canonicalJson, canonicalUrl, contentHashes, sha256 } from "../hash.js";
import { validatePublicUrl } from "../http.js";
import type { ConnectorContext, DiscoveryInput, DiscoveryResult, FetchResult, FetchedDocument, HttpRequestOptions, HttpResult, NormalizedSourceRecord, Provenance, SourceAccess, SourceAdapter, SourceRecord } from "../types.js";

type LandSourceId = "gov-akimat" | "gosexpertiza" | "hearings" | "ecoportal" | "epsd";
interface DocumentSource { id: LandSourceId; name: string; root: string; hosts: string[]; login: string }
interface DocumentLink { url: string; title: string; locator: string }
const configuredDocumentsCursor = z.object({
  version: z.literal(1), scope: z.string().regex(/^[a-f0-9]{64}$/),
  pending: z.array(z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("root"), url: z.string() }).strict(),
    z.object({ kind: z.literal("attachment"), url: z.string(), parentUrl: z.string(), title: z.string(), locator: z.string() }).strict(),
  ])).max(2_100),
  seen: z.array(z.string()).max(2_100),
}).strict();
const SOURCES: DocumentSource[] = [
  { id: "gov-akimat", name: "GOV.KZ: документы акиматов и государственных органов", root: "https://www.gov.kz/", hosts: ["www.gov.kz", "gov.kz", "api.gov.kz"], login: "https://www.gov.kz/" },
  { id: "gosexpertiza", name: "Госэкспертиза: опубликованные проектные документы", root: "https://www.gosexpertiza.kz/", hosts: ["www.gosexpertiza.kz", "gosexpertiza.kz"], login: "https://www.gosexpertiza.kz/user" },
  { id: "hearings", name: "НБД СОС: общественные слушания и приложения", root: "https://hearings.ndbecology.gov.kz/", hosts: ["hearings.ndbecology.gov.kz"], login: "https://ndbecology.gov.kz/auth/login" },
  { id: "ecoportal", name: "ЕЭП: опубликованные экологические документы", root: "https://ecoportal.kz/", hosts: ["ecoportal.kz", "www.ecoportal.kz"], login: "https://ecoportal.kz/Account/LogOn" },
  // The cabinet's official OIDC redirect is https://id.epsd.kz/cas/oidc/authorize, then /cas/login.
  { id: "epsd", name: "EPSD: доступные проектные документы", root: "https://epsd.kz/", hosts: ["epsd.kz", "www.epsd.kz", "id.epsd.kz"], login: "https://epsd.kz/Modules/security/Account/Register" },
];
const DOCUMENT_TYPES = ["text/html", "application/xhtml+xml", "application/pdf", "text/plain", "application/octet-stream", "application/json",
  "application/vnd.rar", "application/x-rar-compressed", "application/x-rar", "application/rar", "application/zip", "application/x-zip-compressed"];
const govDocumentSchema = z.object({
  id: z.union([z.string().regex(/^[1-9]\d*$/), z.number().int().positive().safe()]),
  projects: z.union([z.string(), z.array(z.string())]).nullish().transform((value) =>
    [...new Set((Array.isArray(value) ? value : [value ?? ""]).flatMap((item) => item.split(";")).map((item) => item.trim()).filter(Boolean))])
    .pipe(z.array(z.string().regex(/^[a-z0-9][a-z0-9-]{0,79}$/))),
  title: z.string().min(1), content: z.string().nullish(),
  documentnumber: z.union([z.string(), z.number()]).nullish(), created_date: z.string().nullish(), updated_date: z.string().nullish(),
  full_text: z.array(z.unknown()).nullish(), other_files: z.array(z.unknown()).nullish(),
});
const EXPERTISE_DATE_KINDS: Record<string, string> = {
  contractdate: "signed_at", BeginWorkDate: "work_started_at", PlaningEndDate: "planned_expertise_completion",
  PlannedIssueRemarksDate: "planned_remarks_at", ActualIssueRemarksDate: "remarks_issued_at",
  PlannedAnswerRemarksDate: "planned_answer_at", ActualAnswerRemarksDate: "remarks_answered_at", ActualIssueConclusionDate: "conclusion_issued_at",
};
const expertiseRowSchema = z.object({
  title: z.string().min(1), objecttype: z.string().nullish(), type: z.number().optional(),
  customer: z.string().nullish(), designer: z.string().nullish(), contractdate: z.string().nullish(),
  BeginWorkDate: z.string().nullish(), PlaningEndDate: z.string().nullish(), PlannedIssueRemarksDate: z.string().nullish(),
  ActualIssueRemarksDate: z.string().nullish(), PlannedAnswerRemarksDate: z.string().nullish(), ActualAnswerRemarksDate: z.string().nullish(),
  ActualIssueConclusionDate: z.string().nullish(),
});

function expertiseRecordKey(row: z.infer<typeof expertiseRowSchema>): string {
  // No row IDs are published. Title/customer/contract identify a row across reordering and status/date updates.
  return sha256(canonicalJson({ title: row.title, customer: row.customer ?? null, contractdate: row.contractdate ?? null }));
}

const INSTITUTIONAL_NAME = /^(?:(?:ТОО|АО|НАО|РГП|РГУ|КГУ|КГП|ГУ|ГКП|ЖШС|АҚ|LLP|JSC)(?=\s|["«“']|$)|Товарищество\s+с\s+ограниченной\s+ответственностью|Акционерное\s+общество|(?:Республиканск|Коммунальн|Государственн)[\p{L}\s-]{0,80}(?:предприят|учрежден))/iu;

function institutionalValue(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const text = value.trim();
  return text && text.length <= 2_000 &&
    !/(?:\bIIN\b|ИИН|физическ|граждан(?:ин|ка)|собственник|владелец|[\p{L}\d._%+-]+@[\p{L}\d.-]+|\+7(?:[ ()-]*\d){10})/iu.test(text) ? text : undefined;
}

function publishInstitutionalFacts(normalized: NormalizedSourceRecord, source: DocumentSource, document: FetchedDocument, values: Record<string, unknown>, locator: string): void {
  const url = new URL(document.url);
  if (!Object.keys(values).length || url.protocol !== "https:" || !source.hosts.includes(url.hostname)) return;
  const basis = `${document.url} — выбранные структурированные институциональные сведения об организациях, проекте, документе и датах; без частных правообладателей, контактов и копирования творческого содержания приложений. Фактические сведения, статьи 6(4), 8(4): https://adilet.zan.kz/rus/docs/Z960000006_`;
  normalized.metadata.publicProjection = { kind: "facts", text: canonicalJson(values), basis, sourceUrl: document.url,
    provenance: [{ sourceUrl: document.url, locator }] };
  normalized.metadata.publicFactsPermitted = true;
  normalized.metadata.publicFactsBasis = basis;
  normalized.metadata.rawPublicDisplay = false;
}

function blockedHtml(document: FetchedDocument, source: DocumentSource): SourceAccess | undefined {
  if (!document.contentType.includes("html")) return undefined;
  const $ = load(decodeText(document.body));
  if ($("form input[name*='captcha' i], form .g-recaptcha, form .h-captcha").length) {
    return sourceAccess("needs_user_action", `Источник ${source.root} требует CAPTCHA; автоматический обход не выполняется.`, { action: source.login });
  }
  const url = new URL(document.url);
  const epsdLogin = source.id === "epsd" && url.hostname === "id.epsd.kz" && /^\/cas\/login\/?$/i.test(url.pathname);
  if ($("input[type='password']").length && (epsdLogin || /\/(?:Account\/(?:LogOn|Login|Register)|auth\/login|user(?:\/login)?)\/?$/i.test(url.pathname))) {
    return sourceAccess("needs_authentication", source.id === "epsd"
      ? `Личный кабинет EPSD требует учетную запись: получена форма входа/регистрации ${url.origin}${url.pathname}; проектные документы не получены. Официальная регистрация: ${source.login}.`
      : `Публичный документ перенаправлен на форму входа ${source.login}.`, { action: source.login });
  }
  return undefined;
}

/** Only exposed links are followed; IDs and guessed download paths never stand in for files. */
function documentLinks(document: FetchedDocument, source: DocumentSource): { links: DocumentLink[]; rejected: string[] } {
  if (!document.contentType.includes("html")) return { links: [], rejected: [] };
  const $ = load(decodeText(document.body));
  const links: DocumentLink[] = [];
  const rejected: string[] = [];
  const seen = new Set<string>();
  $("a[href], iframe[src], embed[src], object[data]").each((index, node) => {
    const element = $(node);
    const raw = element.attr("href") ?? element.attr("src") ?? element.attr("data");
    if (!raw || raw.startsWith("#")) return;
    const title = element.text().replace(/\s+/g, " ").trim() || element.attr("title") || "";
    let url: URL;
    try { url = new URL(raw, document.url); } catch { return; }
    const downloadable = /\.(?:pdf|txt|html?|rar|zip)(?:$|[?#])/i.test(url.href) || /\/(?:LoadFile|DownloadFile|ShowPdf)(?:\/|\?|$)/i.test(url.href) ||
      /\.(?:pdf|txt|rar|zip)$/i.test(title) || element.attr("type") === "application/pdf";
    if (!downloadable) return;
    try { validatePublicUrl(url.href, source.hosts); }
    catch { rejected.push(url.href); return; }
    const id = canonicalUrl(url.href);
    if (seen.has(id) || links.length >= 20) return;
    seen.add(id);
    links.push({ url: url.href, title, locator: `html:${node.type === "tag" ? node.name : "link"}:${index}` });
  });
  return { links, rejected };
}

function documentRequest(source: DocumentSource, context?: ConnectorContext): HttpRequestOptions {
  const cookie = context?.credentials?.cookie;
  return { allowedHosts: source.hosts, acceptedMediaTypes: DOCUMENT_TYPES,
    limits: { maxBytes: 16 * 1024 * 1024, timeoutMs: 30_000 }, signal: context?.signal,
    ...(cookie ? { authentication: { origin: new URL(source.root).origin, headers: { cookie } } } : {}) };
}

interface GovDocumentSession { cookie?: string; requests: number }

/** One public, origin-scoped session per discovery; never retained in records or adapter state. */
async function govDocumentPage(url: string, source: DocumentSource, context?: ConnectorContext, session: GovDocumentSession = { requests: 0 }): Promise<HttpResult> {
  const http = context?.http ?? defaultHttpClient;
  const origin = new URL(source.root).origin;
  if (!session.cookie) {
    session.requests += 1;
    const handshake = await http.request(`${origin}/api/v1/public/_/c/k6`, { method: "POST", json: {},
      headers: { "content-type": "application/json" }, allowedHosts: source.hosts,
      limits: { maxBytes: 64 * 1024, maxRedirects: 0 }, signal: context?.signal });
    if (handshake.access.status !== "available" || !handshake.document) return { access: handshake.access };
    if (handshake.document.status !== 204 || validatePublicUrl(handshake.document.url, source.hosts).origin !== origin) {
      return { access: sourceAccess("needs_user_action", "Публичная инициализация gov.kz не подтверждена; обход ограничений не выполняется.") };
    }
    const cookie = /(?:^|,\s*)_gk6=([^;,\s]+)/.exec(handshake.document.headers["set-cookie"] ?? "")?.[1];
    if (!cookie || cookie.length > 4_096 || /[\u0000-\u0020\u007f]/u.test(cookie)) {
      return { access: sourceAccess("needs_user_action", "gov.kz не выдал ожидаемую публичную сессию _gk6.") };
    }
    session.cookie = cookie;
  }
  session.requests += 1;
  const result = await http.request(url, { ...documentRequest(source, context), acceptedMediaTypes: ["application/json"],
    headers: { "Accept-Language": "ru" }, authentication: { origin, headers: { cookie: `_gk6=${session.cookie}` } },
    limits: { maxBytes: 16 * 1024 * 1024, maxRedirects: 0, timeoutMs: 30_000 } });
  if (!result.document) return result;
  const headers = Object.fromEntries(Object.entries(result.document.headers).filter(([name]) => name.toLowerCase() !== "set-cookie"));
  return { ...result, document: { ...result.document, headers } };
}

function attachIdentity(normalized: NormalizedSourceRecord, record: SourceRecord, content?: { text: string; evidence: Provenance[] }, context: "record" | "publication" = "publication"): void {
  const target = sourceTargetFromRecord(record);
  if (!target) return;
  const text = content?.text ?? normalized.text;
  normalized.identity = content && !text ? { status: "ambiguous", subject: null, method: "programmatic", evidence: [],
    reasons: ["Карточка слушаний не содержит распознанных полей проекта/инициатора; адрес места собрания не используется для идентификации объекта."] } :
    matchSourceTarget(text, target, normalized.url, content ? "record" : context);
  if (content && normalized.identity.evidence.length) normalized.identity.evidence = content.evidence;
  // An exact identifier supplied for this target may link a document, but not confer ownership.
  const cadastralNumber = record.data?.cadastralNumber;
  if (typeof cadastralNumber !== "string" || !cadastralNumber || !target.projectId ||
    normalized.identity.status === "unrelated" && normalized.identity.evidence.length > 0) return;
  const escaped = cadastralNumber.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = text.match(new RegExp(`(?:кадастров[^\\n:]{0,45}(?:номер|№)|кад\\.\\s*(?:номер|№)|cadastral\\s*(?:number|no))\\s*[:№]?\\s*(${escaped})(?![\\d:./-])`, "iu"));
  if (!match) return;
  normalized.identity = { status: "matched", subject: { type: "project", id: target.projectId }, method: "programmatic",
    evidence: content ? content.evidence.filter((item) => item.quote?.includes(match[0])) : [{ sourceUrl: normalized.url, locator: `text:${match.index ?? 0}`, quote: match[0] }],
    reasons: ["В документе явно указан кадастровый номер, переданный для цели; вид права и правообладатель из этого совпадения не выводятся."] };
}

function createLandDocumentAdapter(source: DocumentSource): SourceAdapter {
  const coverage = sourceCoverage("Только ограниченный поиск по цели, прочитанные карточки и явно опубликованные ссылки на HTML/PDF/текст и архивы; не полный реестр экспертиз или прав на землю.", [
    "Совпадение названия без адреса, города или идентификатора остается кандидатом.",
    "Экологическое обсуждение, заключение экспертизы и земельное право — разные документы; правовой статус из наличия приложения не выводится.",
    "Авторские права и персональные данные вложений проверяются отдельно; доступность файла не означает разрешение его публичного показа.",
  ]);

  async function readRecord(record: SourceRecord, context?: ConnectorContext, session: GovDocumentSession = { requests: 0 }): Promise<FetchResult> {
    try { validatePublicUrl(record.url, source.hosts); }
    catch (error) { return { record, access: sourceAccess("error", error instanceof Error ? error.message : "Недопустимый URL документа.") }; }
    const cached = record.document;
    const nativeApi = source.id === "gov-akimat" && new URL(record.url).pathname.startsWith("/api/v1/public/content-manager/documents");
    if (!cached && source.id === "gov-akimat" && !nativeApi) session.requests += 1;
    let result = cached ? { access: sourceAccess("available", "Документ прочитан при обнаружении.", { checkedAt: cached.fetchedAt }), document: cached } :
      nativeApi ? await govDocumentPage(record.url, source, context, session) :
        await (context?.http ?? defaultHttpClient).request(record.url, documentRequest(source, context));
    if (result.access.status !== "available" || !result.document) return { ...result, record };
    const blocked = blockedHtml(result.document, source);
    if (blocked) return { access: blocked, record };
    if (source.id === "gov-akimat" && result.document.contentType.includes("html")) {
      const id = new URL(record.url).pathname.match(/\/documents\/details\/(\d+)\/?$/)?.[1];
      if (id && !extractHtml(decodeText(result.document.body), result.document.url).text) {
        const apiUrl = new URL(`/api/v1/public/content-manager/documents/${id}`, source.root);
        result = await govDocumentPage(apiUrl.href, source, context, session);
        if (result.access.status !== "available" || !result.document) return { ...result, record };
        if (!result.document.contentType.includes("json")) {
          return { record, access: sourceAccess("error", "GOV.KZ documents вернул ответ без JSON документа.") };
        }
      }
    }
    const original = result.document;
    if (source.id === "gov-akimat" && original.contentType.includes("json")) {
      try {
        const row = govDocumentSchema.parse(JSON.parse(decodeText(original.body)));
        const id = new URL(record.url).pathname.match(/\/(?:details\/|documents\/)(\d+)\/?$/)?.[1];
        if (id && String(row.id) !== id) throw new Error("GOV.KZ returned a different document ID");
      } catch {
        return { record, access: sourceAccess("error", "GOV.KZ documents вернул некорректную карточку документа или другой id.") };
      }
    }
    const signature = new TextDecoder("ascii").decode(original.body.subarray(0, 5));
    const document = original.contentType === "application/octet-stream" && signature === "%PDF-" ? { ...original, contentType: "application/pdf" } : original;
    if (document.contentType.includes("html")) {
      const text = extractHtml(decodeText(document.body), document.url).text;
      if (!text) return { record, access: sourceAccess("unsupported", `${document.url} вернул оболочку приложения без текста документа; публичный документ не получен.`) };
    }
    return { ...result, document, record };
  }

  async function expand(records: SourceRecord[], input: DiscoveryInput, context?: ConnectorContext, session: GovDocumentSession = { requests: 0 }): Promise<DiscoveryResult> {
    const limit = Math.min(5, Math.max(1, Math.trunc(input.limit ?? 5)));
    const output: SourceRecord[] = [];
    const seen = new Set<string>();
    const failures: SourceAccess[] = [];
    let reservedAttachments = 0;
    let budgetLimited = false;
    for (const candidate of records.slice(0, limit)) {
      if (output.length >= limit || seen.has(canonicalUrl(candidate.url))) continue;
      // Reserve SPA + native detail acquisition, and keep one slot free so cached cards can be ingested this pass.
      if (source.id === "gov-akimat" && session.requests + reservedAttachments + 2 >= 12) { budgetLimited = true; break; }
      const fetched = await readRecord(candidate, context, session);
      if (fetched.access.status !== "available" || !fetched.document) { failures.push(fetched.access); continue; }
      const attachments = fetched.document.contentType.includes("json") && source.id === "gov-akimat" ? govLinks(fetched.document, source) : documentLinks(fetched.document, source);
      seen.add(canonicalUrl(candidate.url));
      output.push({ ...candidate, document: fetched.document, data: { ...candidate.data, linkedDocuments: attachments.links,
        ...(attachments.rejected.length ? { rejectedAttachmentUrls: attachments.rejected } : {}) } });
      for (const link of attachments.links) {
        if (output.length >= limit) break;
        if (seen.has(canonicalUrl(link.url))) continue;
        // Returned attachment records are fetched by the caller after discovery.
        if (source.id === "gov-akimat" && session.requests + reservedAttachments + 1 > 12) { budgetLimited = true; break; }
        if (source.id === "gov-akimat") reservedAttachments += 1;
        seen.add(canonicalUrl(link.url));
        output.push({ externalId: canonicalUrl(link.url), url: link.url, title: link.title || undefined, kind: "document",
          data: { target: input.target ?? null, cadastralNumber: input.externalIds?.cadastralNumber ?? context?.settings?.cadastralNumber ?? null,
            discoveredOn: candidate.url, discoveryLocator: link.locator, parentExternalId: candidate.externalId } });
      }
    }
    if (!output.length && failures.length) return failedDiscovery(failures[0]!, { ...coverage, limitations: [...coverage.limitations, ...failures.map((failure) => failure.message)] });
    return { access: sourceAccess("available", `Получено карточек и ссылок на документы: ${output.length}.`), records: output,
      coverage: { ...coverage, limitations: [...coverage.limitations, ...failures.map((failure) => failure.message),
        ...(budgetLimited ? ["Достигнут бюджет acquisition GOV.KZ: часть карточек или приложений не проверена; поиск неполон."] : [])] } };
  }
  async function configuredDocuments(records: SourceRecord[], input: DiscoveryInput, context?: ConnectorContext): Promise<DiscoveryResult> {
    const output: SourceRecord[] = [];
    try {
      const limit = Math.min(5, Math.max(1, Math.trunc(input.limit ?? 5)));
      const scope = sha256(canonicalJson({ source: source.id, urls: records.map(record => record.url),
        input: { ...input, cursor: undefined }, cadastralNumber: input.externalIds?.cadastralNumber ?? context?.settings?.cadastralNumber ?? null }));
      const roots = new Map<string, SourceRecord>();
      for (const record of records) if (!roots.has(record.externalId)) roots.set(record.externalId, record);
      let state: z.infer<typeof configuredDocumentsCursor> = { version: 1, scope,
        pending: [...roots.values()].map(record => ({ kind: "root", url: record.url })), seen: [] };
      if (input.cursor !== undefined) {
        if (input.cursor.length > 2_000_000 || !/^[A-Za-z0-9_-]+$/.test(input.cursor)) throw new Error("Некорректный курсор настроенных документов.");
        const envelope: unknown = JSON.parse(Buffer.from(input.cursor, "base64url").toString("utf8"));
        const reference = z.object({ version: z.literal(1), scope: z.literal(scope), key: z.string() }).strict().safeParse(envelope);
        state = configuredDocumentsCursor.parse(reference.success ? await context?.loadDiscoveryContinuation?.(reference.data.key) : envelope);
        if (state.scope !== scope) throw new Error("Курсор не соответствует источнику, списку документов или цели.");
      }
      const seen = new Set<string>();
      for (const url of state.seen) {
        validatePublicUrl(url, source.hosts);
        if (canonicalUrl(url) !== url || seen.has(url)) throw new Error("Некорректные выданные документы в курсоре.");
        seen.add(url);
      }
      const queued = new Set(seen);
      const remainingRoots: string[] = [];
      for (const item of state.pending) {
        validatePublicUrl(item.url, source.hosts);
        const id = canonicalUrl(item.url);
        if (queued.has(id)) throw new Error("Повтор документа в курсоре.");
        queued.add(id);
        if (item.kind === "root") {
          if (roots.get(id)?.url !== item.url) throw new Error("Курсор содержит ненастроенный документ.");
          remainingRoots.push(id);
        } else if (roots.get(canonicalUrl(item.parentUrl))?.url !== item.parentUrl || !seen.has(canonicalUrl(item.parentUrl))) {
          throw new Error("Вложение курсора не связано с прочитанным настроенным документом.");
        }
      }
      if (canonicalJson(remainingRoots) !== canonicalJson([...roots.keys()].filter(id => !seen.has(id))) ||
        state.pending.length + state.seen.length > roots.size * 21) throw new Error("Курсор потерял настроенный документ или превысил лимит.");
      const session: GovDocumentSession = { requests: 0 };
      let reservedAttachments = 0;
      let failure: SourceAccess | undefined;
      while (state.pending.length && output.length < limit) {
        const item = state.pending[0]!;
        const id = canonicalUrl(item.url);
        if (item.kind === "root") {
          if (source.id === "gov-akimat" && session.requests + reservedAttachments + 2 >= 12) break;
          const candidate = roots.get(id)!;
          try {
            const fetched = await readRecord(candidate, context, session);
            if (fetched.access.status !== "available" || !fetched.document) {
              failure = fetched.access.status === "available" ? sourceAccess("error", "Настроенный документ не получен.") : fetched.access;
              break;
            }
            const attachments = fetched.document.contentType.includes("json") && source.id === "gov-akimat"
              ? govLinks(fetched.document, source) : documentLinks(fetched.document, source);
            output.push({ ...candidate, document: fetched.document, data: { ...candidate.data, linkedDocuments: attachments.links,
              ...(attachments.rejected.length ? { rejectedAttachmentUrls: attachments.rejected } : {}) } });
            state.pending.shift();
            for (const link of attachments.links.slice(0, 20)) {
              const linkId = canonicalUrl(link.url);
              if (queued.has(linkId)) continue;
              queued.add(linkId);
              state.pending.push({ kind: "attachment", ...link, parentUrl: candidate.url });
            }
          } catch {
            failure = sourceAccess("error", "Не удалось получить или прочитать настроенный документ; продолжение сохранено на нём.");
            break;
          }
        } else {
          if (source.id === "gov-akimat" && session.requests + reservedAttachments + 1 > 12) break;
          if (source.id === "gov-akimat") reservedAttachments += 1;
          output.push({ externalId: id, url: item.url, title: item.title || undefined, kind: "document",
            data: { target: input.target ?? null, cadastralNumber: input.externalIds?.cadastralNumber ?? context?.settings?.cadastralNumber ?? null,
              discoveredOn: item.parentUrl, discoveryLocator: item.locator, parentExternalId: canonicalUrl(item.parentUrl) } });
          state.pending.shift();
        }
        seen.add(id);
        state.seen.push(id);
      }
      // Reuse the public-web continuation envelope; only metadata, never bodies or credentials, enters the snapshot.
      const nextCursor = state.pending.length ? Buffer.from(JSON.stringify(context?.saveDiscoveryContinuation
        ? { version: 1, scope, key: await context.saveDiscoveryContinuation(state) } : state)).toString("base64url") : undefined;
      if (nextCursor && nextCursor.length > 2_000_000) throw new Error("Продолжение настроенных документов превысило ограниченный размер.");
      return { access: failure ?? sourceAccess("available", `Получено настроенных документов и ссылок: ${output.length}; ${nextCursor ? "продолжение сохранено" : "настроенный список исчерпан"}.`),
        records: output, ...(nextCursor ? { nextCursor } : {}), coverage: { ...coverage, limitations: [...coverage.limitations,
          "Только до 100 настроенных URL, до 5 записей на ответ и до 20 опубликованных вложений на карточку; не полный поиск источника."] } };
    } catch {
      return { ...failedDiscovery(sourceAccess("error", "Некорректный курсор настроенных документов, область запроса или состояние продолжения."), coverage), records: output };
    }
  }


  return {
    id: source.id, name: source.name,
    capabilities: adapterCapabilities({ transports: ["http", "html", "pdf", "json"], discovery: true, access: "public", coverage: coverage.description,
      rights: { status: "not_confirmed", note: "Официальное происхождение фактов, права на оригинал и право показа персональных данных проверяются раздельно." }, limitations: coverage.limitations }),
    async discover(input: DiscoveryInput = {}, context?: ConnectorContext): Promise<DiscoveryResult> {
      if (input.limit !== undefined && (!Number.isFinite(input.limit) || input.limit < 1)) return failedDiscovery(sourceAccess("error", "limit должен быть положительным числом."), coverage);
      const hasCursor = input.cursor !== undefined;
      const configured = context?.settings?.documentUrls;
      if (configured !== undefined && (!Array.isArray(configured) || configured.some((url) => typeof url !== "string") || configured.length > 100)) {
        return failedDiscovery(sourceAccess("error", "documentUrls должен содержать не более 100 публичных URL документов."), coverage);
      }
      const urls = input.url ? [input.url] : Array.isArray(configured) ? configured : [];
      if (urls.length) {
        const records: SourceRecord[] = [];
        for (const value of urls) {
          try {
            const url = validatePublicUrl(value, source.hosts);
            if (url.pathname === "/" || /\/(?:Account\/LogOn|auth\/login|user)\/?$/i.test(url.pathname)) {
              return failedDiscovery(sourceAccess("needs_configuration", "Главная страница или форма входа не является проектным документом; нужен URL опубликованной карточки/файла.", { action: source.login }), coverage);
            }
            records.push({ externalId: canonicalUrl(url.href), url: url.href, kind: "document", data: { target: input.target ?? null,
              cadastralNumber: input.externalIds?.cadastralNumber ?? context?.settings?.cadastralNumber ?? null } });
          } catch (error) { return failedDiscovery(sourceAccess("error", error instanceof Error ? error.message : "Недопустимый URL."), coverage); }
        }
        return configuredDocuments(records, input, context);
      }
      if (hasCursor) return failedDiscovery(sourceAccess("unsupported", "Продолжение доступно только для настроенного списка прямых ссылок."), coverage);
      const address = input.target?.address;
      const house = address ? /(\d+[а-яa-z]?(?:\/\d+[а-яa-z]?)?)\s*$/iu.exec(address) : null;
      const street = house && address ? address.slice(0, house.index).match(/[\p{L}]{3,}/gu)?.at(-1) : undefined;
      const queryValues = source.id === "gov-akimat"
        ? [input.target?.bins?.[0], input.target?.projectName, street ?? address, input.target?.developerNames?.[0]]
        : [input.target?.projectName, street ?? address, input.target?.developerNames?.[0], input.target?.bins?.[0]];
      const queries = input.query ? [input.query.trim()].filter(Boolean) :
        [...new Set(queryValues.map((value) => value?.trim()).filter((value): value is string => Boolean(value)))].slice(0, 3);
      if (!queries.length) return failedDiscovery(sourceAccess("needs_configuration", "Передайте target с названием, адресом или БИН либо URL опубликованного документа."), coverage);
      const http = context?.http ?? defaultHttpClient;
      const candidates: SourceRecord[] = [];
      const limit = Math.min(5, Math.max(1, Math.trunc(input.limit ?? 5)));
      if (source.id === "gov-akimat") {
        const project = context?.settings?.projects;
        if (project !== undefined && (typeof project !== "string" || !/^[a-z0-9][a-z0-9-]{0,79}$/.test(project))) {
          return failedDiscovery(sourceAccess("error", "projects должен быть точным идентификатором органа gov.kz."), coverage);
        }
        const seen = new Set<string>();
        const session: GovDocumentSession = { requests: 0 };
        const completedFilters = new Set<string>();
        const limitations = [...coverage.limitations,
          "Проверяются только целевые фильтры title/content, не более двух страниц по пять строк на фильтр и шести API-страниц всего; пустая выборка не доказывает отсутствие документов во всех органах или приложениях."];
        let incomplete = false;
        // First visit every title/content alternative before spending requests on second pages.
        search: for (let page = 1; page <= 2; page += 1) {
          for (const query of queries) {
            for (const field of ["title", "content"] as const) {
              const filter = `${field}:${query}`;
              if (completedFilters.has(filter)) continue;
              // Bootstrap + six targeted pages leave five of the collector's twelve requests for acquisition.
              if (session.requests >= 7) { incomplete = true; break search; }
              const url = new URL("/api/v1/public/content-manager/documents", source.root);
              url.search = new URLSearchParams({ [field]: `contains:${query}`, page: String(page), size: "5", "sort-by": "created_date:DESC" }).toString();
              if (typeof project === "string") url.searchParams.set("projects", project);
              const result = await govDocumentPage(url.href, source, context, session);
              if (result.access.status !== "available" || !result.document) return failedDiscovery(result.access, { ...coverage, limitations });
              let rows: unknown;
              try { rows = JSON.parse(decodeText(result.document.body)); }
              catch { return failedDiscovery(sourceAccess("error", "GOV.KZ documents вернул не JSON."), { ...coverage, limitations }); }
              if (!Array.isArray(rows) || rows.length > 5) {
                return failedDiscovery(sourceAccess("error", "GOV.KZ documents не вернул ограниченный массив документов; ошибка API не является пустой выдачей."), { ...coverage, limitations });
              }
              for (const [index, value] of rows.entries()) {
                const parsed = govDocumentSchema.safeParse(value);
                if (!parsed.success || !parsed.data.projects.length || typeof project === "string" && !parsed.data.projects.includes(project)) {
                  return failedDiscovery(sourceAccess("error", "GOV.KZ documents вернул запись без читаемых id/title/projects либо вне выбранного органа."), { ...coverage, limitations });
                }
                const row = parsed.data;
                const id = String(row.id);
                if (seen.has(id)) continue;
                seen.add(id);
                const slug = typeof project === "string" ? project : row.projects[0]!;
                const documentUrl = new URL(`/org/${slug}/documents/details/${id}?lang=ru`, source.root).href;
                candidates.push({ externalId: canonicalUrl(documentUrl), url: documentUrl, kind: "official_notice", title: row.title,
                  data: { target: input.target ?? null, discoveredOn: url.href, query, discoveryLocator: `json:$[${index}]`,
                    cadastralNumber: input.externalIds?.cadastralNumber ?? context?.settings?.cadastralNumber ?? null } });
                if (candidates.length >= limit) { incomplete = true; break search; }
              }
              if (rows.length < 5) completedFilters.add(filter);
              if (page === 2 && rows.length === 5) incomplete = true;
            }
          }
        }
        if (incomplete) limitations.push("Достигнут лимит карточек или страниц GOV.KZ; целевой поиск неполон, дальнейшие результаты не проверены.");
        const expanded = await expand(candidates, input, context, session);
        return { ...expanded, access: expanded.access.status === "available" ? sourceAccess("available", candidates.length
          ? `Получено карточек и ссылок на документы: ${expanded.records.length}; поиск ограничен целевыми фильтрами.`
          : "В проверенных целевых фильтрах GOV.KZ совпадений нет; отсутствие документов в других органах, полях или приложениях не установлено.") : expanded.access,
          coverage: { ...coverage, limitations: [...limitations, ...expanded.coverage.limitations.filter((value) => !coverage.limitations.includes(value))] } };
      }
      if (source.id === "hearings" || source.id === "ecoportal") {
        for (const [index, query] of queries.entries()) {
          const url = new URL("/Public/PubHearings/PublicHearingIndex", source.root);
          const customerQuery = !input.query && query === input.target?.developerNames?.[0];
          url.search = new URLSearchParams({ [customerQuery ? "customerName" : "projectName"]: query,
            begin: typeof context?.settings?.begin === "string" ? context.settings.begin : "01/01/2000" }).toString();
          const city = input.target?.city;
          const knownOblast = city && /^(?:Оскемен|Өскемен|Усть[- ]Каменогорск|Oskemen|Ust Kamenogorsk)$/iu.test(city) ? "54518" : undefined;
          const oblast = input.externalIds?.oblast ?? context?.settings?.oblast ?? knownOblast;
          if (typeof oblast === "string" || typeof oblast === "number") url.searchParams.set("oblast", String(oblast));
          const result = await http.request(url.href, documentRequest(source, context));
          if (result.access.status !== "available" || !result.document) return failedDiscovery({ ...result.access,
            ...(source.id === "ecoportal" ? { action: "https://hearings.ndbecology.gov.kz/Public/PubHearings/PublicHearingIndex" } : {}) }, coverage);
          const blocked = blockedHtml(result.document, source);
          if (blocked) return failedDiscovery(blocked, coverage);
          const $ = load(decodeText(result.document.body));
          const applied = $(customerQuery ? "input[name='customerName']" : "input[name='projectName']").attr("value");
          if (applied?.trim() !== query.trim()) {
            return failedDiscovery(sourceAccess("unsupported", `${url.href} не подтвердил применение фильтра. Главная страница или перенаправление на новый портал не считается пустым результатом.`, { action: source.id === "ecoportal" ? "https://hearings.ndbecology.gov.kz/Public/PubHearings/PublicHearingIndex" : source.login }), coverage);
          }
          const detailLinks = $("a[href*='PublicHearingDetail']");
          detailLinks.each((linkIndex, element) => {
            if (candidates.length >= limit) return;
            const link = $(element);
            try {
              const documentUrl = validatePublicUrl(new URL(link.attr("href")!, result.document!.url).href, source.hosts);
              const heading = link.closest(".timeline-item").find("h6, h5, h4").first().text().replace(/\s+/g, " ").trim();
              const summary = `${heading}\n${link.closest(".timeline-item").find("p.lead").text()}`;
              if (input.target && matchSourceTarget(summary, input.target, documentUrl.href, "publication").status === "unrelated") return;
              candidates.push({ externalId: canonicalUrl(documentUrl.href), url: documentUrl.href, title: heading || undefined, kind: "official_notice",
                data: { target: input.target ?? null, discoveredOn: url.href, discoveryLocator: `html:query:${index}:a:${linkIndex}`, query,
                  cadastralNumber: input.externalIds?.cadastralNumber ?? context?.settings?.cadastralNumber ?? null } });
            } catch { /* A foreign link is not followed. */ }
          });
          if (!detailLinks.length && !/(?:Всего|Total)\s*:\s*0\b/iu.test($.text())) {
            return failedDiscovery(sourceAccess("error", `Нет читаемых карточек и явного нулевого счетчика на ${url.href}; пустота не подтверждена.`), coverage);
          }
          if (candidates.length >= limit) break;
        }
        return expand(candidates, input, context);
      }
      if (source.id === "gosexpertiza") {
        const mapUrl = new URL("/about/podraz", source.root);
        const map = await http.request(mapUrl.href, documentRequest(source, context));
        if (map.access.status !== "available" || !map.document) return failedDiscovery(map.access, coverage);
        const html = decodeText(map.document.body);
        const branches = [...html.matchAll(/^\s*(\d{3}):\['([^']+)'/gm)].map((match) => ({ id: Number(match[1]), city: match[2]! }));
        const city = input.target?.city ?? input.region?.name;
        const aliases = city && /^(?:Оскемен|Өскемен|Усть[- ]Каменогорск|Oskemen|Ust Kamenogorsk)$/iu.test(city) ? ["Усть-Каменогорск"] : city ? [city] : [];
        const configuredBranch = input.externalIds?.branchId ?? context?.settings?.branchId;
        let branch = configuredBranch === undefined ? branches.find((item) => aliases.some((alias) => alias.toLowerCase() === item.city.toLowerCase()))?.id : Number(configuredBranch);
        if (!branch || !branches.some((item) => item.id === branch)) return failedDiscovery(sourceAccess("needs_configuration", "Укажите город цели или branchId, опубликованный на https://www.gosexpertiza.kz/about/podraz; общереспубликанский обход не выполняется."), coverage);
        // The published map merges these offices into regional feeds.
        const mergedBranches: Record<number, number> = { 107: 109, 108: 109, 110: 112, 103: 106 };
        branch = mergedBranches[branch] ?? branch;
        const url = new URL(`/@/files/gosexpertiza/map/data${branch}.json`, source.root);
        const result = await http.request(url.href, { ...documentRequest(source, context), acceptedMediaTypes: ["application/json"], limits: { maxBytes: 4 * 1024 * 1024 } });
        if (result.access.status !== "available" || !result.document) return failedDiscovery(result.access, coverage);
        let rows: unknown;
        try { rows = JSON.parse(decodeText(result.document.body)); }
        catch { return failedDiscovery(sourceAccess("error", `Госэкспертиза ${url.href} вернула не JSON.`), coverage); }
        if (!Array.isArray(rows) || rows.length > 2_000) return failedDiscovery(sourceAccess("error", "Региональная выдача Госэкспертизы не является ограниченным массивом проектных записей."), coverage);
        for (const [index, value] of rows.entries()) {
          if (candidates.length >= limit) break;
          const parsed = expertiseRowSchema.safeParse(value);
          if (!parsed.success) return failedDiscovery(sourceAccess("error", `Нечитаемая проектная запись Госэкспертизы json:$[${index}].`), coverage);
          const row = parsed.data;
          const text = `${row.title}\n${row.customer ?? ""}\n${row.designer ?? ""}`;
          const identity = input.target ? matchSourceTarget(text, input.target, url.href) : undefined;
          const queryMatch = input.query && text.toLocaleLowerCase("ru").includes(input.query.toLocaleLowerCase("ru"));
          if (identity?.status === "unrelated" || !identity && !queryMatch) continue;
          const key = expertiseRecordKey(row);
          candidates.push({ externalId: `branch-${branch}:${key}`, url: url.href, title: row.title, kind: "official_notice", document: result.document,
            data: { target: input.target ?? null, registryKey: key, registryRowIndex: index, branchId: branch, discoveredOn: mapUrl.href,
              discoveryLocator: `json:$[${index}]`, cadastralNumber: input.externalIds?.cadastralNumber ?? context?.settings?.cadastralNumber ?? null } });
        }
        return { access: sourceAccess("available", `Проверен региональный файл ${url.href}; кандидатов по цели: ${candidates.length}.`), records: candidates,
          coverage: { ...coverage, limitations: [...coverage.limitations, `Только региональный файл филиала ${branch}; это не полный архив экспертных заключений.`] } };
      }
      const landingUrl = new URL("/Home/Main", source.root);
      const landing = await http.request(landingUrl.href, documentRequest(source, context));
      if (landing.access.status !== "available" || !landing.document) return failedDiscovery(landing.access, coverage);
      const blocked = blockedHtml(landing.document, source);
      if (blocked) return failedDiscovery(blocked, coverage);
      const $ = load(decodeText(landing.document.body));
      const cabinet = $("a[href='/Modules/Requests/Requests/Index']").first().attr("href");
      if (!cabinet) return failedDiscovery(sourceAccess("unsupported", `${landingUrl.href} не содержит публичного поиска проектных документов; каталог и доступ по ролям не подтверждены.`, { action: source.login }), coverage);
      const access = await http.request(new URL(cabinet, landing.document.url).href, documentRequest(source, context));
      if (access.access.status !== "available" || !access.document) return failedDiscovery({ ...access.access,
        message: `${access.access.message}; личный кабинет EPSD, официальная регистрация: ${source.login}.`, action: source.login }, coverage);
      const authentication = blockedHtml(access.document, source);
      return failedDiscovery(authentication ?? sourceAccess("needs_authentication",
        `Проектные документы EPSD открываются через личный кабинет ${new URL(cabinet, landing.document.url).href}; анонимный поиск заключений не опубликован. Нужен разрешенный доступ организации; регистрация ${source.login}.`,
        { action: source.login }), coverage);
    },
    fetch: readRecord,
    async normalize(fetched: FetchResult, context?: ConnectorContext): Promise<NormalizedSourceRecord> {
      if (fetched.access.status !== "available" || !fetched.document) throw new Error(`Land document is unavailable: ${fetched.access.status}`);
      let normalized: NormalizedSourceRecord;
      if (source.id === "gov-akimat" && fetched.document.contentType.includes("json")) {
        const parsed: unknown = JSON.parse(decodeText(fetched.document.body));
        const row = govDocumentSchema.parse(parsed);
        const urlId = new URL(fetched.record.url).pathname.match(/\/(?:details\/|documents\/)(\d+)\/?$/)?.[1];
        if (urlId && String(row.id) !== urlId) throw new Error("GOV.KZ returned a different document ID");
        const escapedTitle = row.title.replace(/[<>&]/g, (character) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;" })[character]!);
        const body = new TextEncoder().encode(`<title>${escapedTitle}</title><main><h1>${escapedTitle}</h1>${row.content ?? ""}</main>`);
        normalized = await normalizeFetchedDocument(source.id, { ...fetched, document: { ...fetched.document, body, contentType: "text/html" } }, fetched.record.kind ?? "official_notice", context);
        const sourceDates = [row.created_date, row.updated_date].filter((value): value is string => Boolean(value));
        normalized = { ...normalized, ...contentHashes(fetched.document.body, { title: row.title, content: normalized.text, sourceDates, fullText: row.full_text, otherFiles: row.other_files }),
          metadata: { ...normalized.metadata, documentId: String(row.id), documentNumber: row.documentnumber ?? null, projects: row.projects ?? null,
            sourceCreatedAt: row.created_date ?? null, sourceUpdatedAt: row.updated_date ?? null, apiUrl: fetched.document.url,
            linkedDocuments: govLinks(fetched.document, source).links } };
        const provenance: Provenance = { sourceUrl: fetched.document.url, locator: "json:$.content" };
        normalized.provenance = [provenance];
        const facts: Record<string, unknown> = { documentId: String(row.id) };
        if (row.projects.length === 1) facts.institutionCode = row.projects[0];
        else if (row.projects.length > 1) facts.institutionCodes = row.projects;
        const number = institutionalValue(typeof row.documentnumber === "number" ? String(row.documentnumber) : row.documentnumber);
        if (number) facts.documentNumber = number;
        for (const key of ["created_date", "updated_date"] as const) {
          const date = row[key] ? parseSourceDate(row[key]!) : null;
          if (date) facts[key] = date.value;
        }
        publishInstitutionalFacts(normalized, source, fetched.document, facts, "json:$");
      } else if (source.id === "gosexpertiza" && fetched.document.contentType.includes("json") && typeof fetched.record.data?.registryKey === "string") {
        const values: unknown = JSON.parse(decodeText(fetched.document.body));
        if (!Array.isArray(values) || values.length > 2_000) throw new Error("Unexpected regional expertise collection");
        const index = values.findIndex((value) => {
          const row = expertiseRowSchema.safeParse(value);
          return row.success && expertiseRecordKey(row.data) === fetched.record.data!.registryKey;
        });
        if (index < 0) throw new Error("The selected expertise record is no longer present in its official regional response");
        const row = expertiseRowSchema.parse(values[index]);
        const body = new TextEncoder().encode(`<main>${Object.entries(row).filter(([, value]) => value !== null && value !== undefined).map(([key, value]) => `<p>${key}: ${String(value)}</p>`).join("")}</main>`);
        normalized = await normalizeFetchedDocument(source.id, { ...fetched, document: { ...fetched.document, body, contentType: "text/html" } }, "official_notice", context);
        normalized.title = row.title;
        normalized = { ...normalized, ...contentHashes(fetched.document.body, row, row), provenance: [{ sourceUrl: fetched.document.url, locator: `json:$[${index}]`, quote: row.title }],
          metadata: { registryUrl: fetched.document.url, registryKey: fetched.record.data.registryKey, registryRowIndex: index,
            registryFields: row, rowVersion: sha256(canonicalJson(row)), branchId: fetched.record.data.branchId } };
        normalized.dates = Object.entries(row).flatMap(([key, value]) => {
          const parsed = typeof value === "string" && EXPERTISE_DATE_KINDS[key] ? parseSourceDate(value) : null;
          return parsed ? [{ ...parsed, kind: EXPERTISE_DATE_KINDS[key]!, provenance: { sourceUrl: fetched.document!.url, locator: `json:$[${index}].${key}`, quote: String(value) } }] : [];
        });
        normalized.participants = (["customer", "designer"] as const).flatMap((role) => row[role] ? [{ name: row[role]!, bin: null, role,
          provenance: { sourceUrl: fetched.document!.url, locator: `json:$[${index}].${role}`, quote: row[role]! } }] : []);
        const facts: Record<string, unknown> = {};
        for (const role of ["customer", "designer"] as const) {
          const name = institutionalValue(row[role]);
          if (name && INSTITUTIONAL_NAME.test(name)) facts[role] = name;
        }
        if (facts.customer) {
          const title = institutionalValue(row.title);
          const objecttype = institutionalValue(row.objecttype);
          if (title) facts.project = title;
          if (objecttype) facts.objecttype = objecttype;
        }
        if (Object.keys(facts).length) {
          if (row.type !== undefined) facts.type = row.type;
          if (normalized.dates.length) facts.dates = normalized.dates.map(({ kind, value, precision }) => ({ kind, value, precision }));
          publishInstitutionalFacts(normalized, source, fetched.document, facts, `json:$[${index}]`);
        }
      } else normalized = await normalizeFetchedDocument(source.id, fetched, fetched.record.kind ?? "document", context);
      const links = documentLinks(fetched.document, source);
      normalized.parserVersion = `land-documents-1:${normalized.parserVersion}`;
      normalized.metadata = { ...normalized.metadata, target: fetched.record.data?.target ?? null, discoveredOn: fetched.record.data?.discoveredOn ?? null,
        discoveryLocator: fetched.record.data?.discoveryLocator ?? null, parentExternalId: fetched.record.data?.parentExternalId ?? null,
        sourceDocumentUrl: fetched.record.url, finalDocumentUrl: fetched.document.url, sourceEtag: fetched.document.headers.etag ?? null,
        sourceLastModified: fetched.document.headers["last-modified"] ?? null, documentVersion: normalized.rawHash,
        ...(links.links.length ? { linkedDocuments: links.links } : {}), rejectedAttachmentUrls: links.rejected,
        ownershipEstablished: false, publicDisplayPermission: false, rawPublicDisplay: false };
      normalized.warnings.push(...coverage.limitations);
      let identityContent: { text: string; evidence: Provenance[] } | undefined;
      if ((source.id === "hearings" || source.id === "ecoportal") && fetched.document.contentType.includes("html") &&
        new URL(fetched.record.url).pathname.includes("PublicHearingDetail")) {
        const $ = load(decodeText(fetched.document.body));
        const fields: Provenance[] = [];
        const noticeFacts: Record<string, string> = {};
        let noticeProject: string | undefined;
        let initiatorBin: string | undefined;
        $("p").each((index, node) => {
          const paragraph = $(node);
          const label = paragraph.children("b, strong").first().text().replace(/\s+/g, " ").trim();
          const quote = paragraph.text().replace(/\s+/g, " ").trim();
          const value = quote.startsWith(label) ? quote.slice(label.length).replace(/^\s*:\s*/u, "").trim() : "";
          if (/^(?:№\s*регистрации|Registration\s*(?:number|no)|Тіркеу)/iu.test(label) && /^[a-z\d./ -]{3,80}$/iu.test(value)) noticeFacts.registrationNumber = value;
          if (/^1\.\s*(?:Инициатор|Initiator|Бастамашы)/iu.test(label)) {
            const name = institutionalValue(value);
            if (name && INSTITUTIONAL_NAME.test(name)) noticeFacts.initiator = name;
          }
          if (/^1\.1\.\s*(?:БИН|BIN|БСН)/iu.test(label) && /^\d{12}$/u.test(value)) initiatorBin = value;
          if (/^(?:По проекту|Project\s*:|Жоба)/iu.test(label)) noticeProject = institutionalValue(value);
          if (/^2\.1\.\s*(?:Дата|Date|Күн)/iu.test(label)) {
            const date = parseSourceDate(value);
            if (date) noticeFacts.hearingDate = date.value;
          }
          if (!/^(?:По проекту|Project\s*:|Жоба|1\.\s*(?:Инициатор|Initiator)|1\.1\.\s*(?:БИН|BIN|БСН)|4\.\s*(?:Повестка|Agenda)|5\.[24]\.)/iu.test(label)) return;
          if (quote) fields.push({ sourceUrl: fetched.document!.url, locator: `html:p:${index}`, quote });
        });
        identityContent = { text: fields.map((field) => field.quote).join("\n"), evidence: fields };
        normalized.metadata.identityFields = fields;
        if (noticeFacts.initiator && initiatorBin) noticeFacts.initiatorBin = initiatorBin;
        if (noticeFacts.initiator && noticeProject) noticeFacts.project = noticeProject;
        publishInstitutionalFacts(normalized, source, fetched.document, noticeFacts, "html:p");
      }
      attachIdentity(normalized, fetched.record, identityContent, source.id === "gosexpertiza" && fetched.document.contentType.includes("json") ? "record" : "publication");
      return normalized;
    },
  };
}

function govLinks(document: FetchedDocument, source: DocumentSource): { links: DocumentLink[]; rejected: string[] } {
  const row = govDocumentSchema.parse(JSON.parse(decodeText(document.body)));
  const htmlDocument = { ...document, body: new TextEncoder().encode(row.content ?? ""), contentType: "text/html" };
  const result = documentLinks(htmlDocument, source);
  const seen = new Set(result.links.map((link) => canonicalUrl(link.url)));
  const visit = (value: unknown, locator: string, depth: number): void => {
    if (depth > 5 || result.links.length >= 20 || value === null || typeof value !== "object") return;
    if (Array.isArray(value)) { value.slice(0, 20).forEach((item, index) => visit(item, `${locator}[${index}]`, depth + 1)); return; }
    let title = "";
    if ("name" in value && typeof value.name === "string") title = value.name;
    for (const [key, item] of Object.entries(value)) {
      if (typeof item === "string" && /^(?:url|href|file_url|download_url|path)$/i.test(key) && /(?:\.(?:pdf|txt|rar|zip)(?:$|[?#])|\/uploads\/)/i.test(item)) {
        try {
          const url = validatePublicUrl(new URL(item.replace("/api/v1/public/assets/", "/uploads/"), source.root).href, source.hosts);
          const id = canonicalUrl(url.href);
          if (!seen.has(id)) { result.links.push({ url: url.href, title, locator: `${locator}.${key}` }); seen.add(id); }
        } catch { result.rejected.push(item); }
      } else if (item && typeof item === "object") visit(item, `${locator}.${key}`, depth + 1);
    }
  };
  visit(row.full_text, "json:$.full_text", 0);
  visit(row.other_files, "json:$.other_files", 0);
  return result;
}

export const landDocumentAdapters: SourceAdapter[] = SOURCES.map(createLandDocumentAdapter);
