import { load } from "cheerio";
import { adapterCapabilities, defaultHttpClient, failedDiscovery, normalizeFetchedDocument, sourceAccess, sourceCoverage } from "../common.js";
import { decodeText } from "../extraction.js";
import { contentHashes, normalizeText } from "../hash.js";
import { validatePublicUrl } from "../http.js";
import { matchSourceTarget, sourceTargetFromRecord } from "../entity-match.js";
import type { ConnectorContext, DiscoveryResult, FetchResult, NormalizedSourceRecord, SourceAdapter, SourceRecord } from "../types.js";

const SEARCH_URL = "https://office.sud.kz/courtActs/";
const HOSTS = ["office.sud.kz", "sud.gov.kz", "www.sud.gov.kz"];
const LIMITS = { maxBytes: 8 * 1024 * 1024, maxRedirects: 3, timeoutMs: 30_000, minIntervalMs: 1_000, maxUrlLength: 4_096 };
const COVERAGE = sourceCoverage("Банк судебных актов Верховного суда: публичная форма поиска по ИИН/БИН и доступные прямые официальные PDF актов.", [
  "Публичная форма содержит обязательную reCAPTCHA; без разрешенного машинного доступа поиск и отсутствие дел не подтверждаются.",
  "Ссылка на форму, пустой список без выполненного поиска и регистрационная страница не являются судебными актами.",
  "Публичный поиск и скачивание могут иметь разные CAPTCHA. Они не обходятся и не решаются автоматически.",
  "В фактическую проекцию включаются реквизиты дела, даты и юридические лица; ИИН, личные контакты и банковские реквизиты не публикуются.",
]);

function directActUrl(value: string): URL {
  const url = validatePublicUrl(value, HOSTS);
  if (!/\.pdf$/i.test(url.pathname) || /(?:captcha|token|ticket|password|session|signature)/i.test([...url.searchParams.keys()].join(" "))) throw new Error("Нужен прямой публичный официальный PDF судебного акта, а не форма, билет скачивания или URL с токеном.");
  return url;
}

/** The live search form is probed every run. Its challenge is an access blocker, never a successful empty result. */
export const courtRegisterAdapter: SourceAdapter = {
  id: "court", name: "Верховный суд, банк судебных актов",
  capabilities: adapterCapabilities({ transports: ["http", "html", "pdf"], discovery: true, access: "public", coverage: COVERAGE.description,
    rights: { status: "not_confirmed", note: "Публикация полных актов и персональных сведений не разрешается автоматически; первичный официальный PDF хранится отдельно." }, limits: LIMITS, limitations: COVERAGE.limitations }),
  async discover(input = {}, context): Promise<DiscoveryResult> {
    if (input.url) {
      try {
        const url = directActUrl(input.url);
        return { access: sourceAccess("available", "Выбран прямой публичный URL официального PDF; содержание акта будет проверено при загрузке."), records: [{ externalId: url.toString(), url: url.toString(), kind: "court_act", ...(input.target ? { data: { target: input.target } } : {}) }], coverage: COVERAGE };
      } catch (error) { return failedDiscovery(sourceAccess("needs_configuration", error instanceof Error ? error.message : "Недопустимый URL акта."), COVERAGE); }
    }
    const result = await (context?.http ?? defaultHttpClient).request(SEARCH_URL, { allowedHosts: HOSTS, signal: context?.signal, limits: LIMITS });
    if (result.access.status !== "available" || !result.document) return failedDiscovery(result.access, COVERAGE);
    if (!result.document.contentType.includes("html")) return failedDiscovery(sourceAccess("error", "Банк судебных актов не вернул ожидаемую форму поиска."), COVERAGE);
    const $ = load(decodeText(result.document.body));
    const binInput = $("input[name$=':iinOrBin']").first();
    const form = binInput.closest("form");
    if (form.find(".g-recaptcha, .h-captcha, input[name*='captcha' i]").length) {
      const action = new URL(form.attr("action") ?? "/courtActs/index.xhtml", result.document.url);
      return failedDiscovery(sourceAccess("needs_user_action", "Официальный поиск судебных актов по БИН требует reCAPTCHA до отправки запроса; отсутствие судебных дел не установлено.", {
        checkedAt: result.document.fetchedAt, httpStatus: result.document.status,
        action: `Разрешенный машинный доступ к ${action.toString()} необходим вместо CAPTCHA. Публичная форма: ${SEARCH_URL}. Ключ API или учетная запись сами по себе не подтверждают обход этой проверки; документированный открытый API не обнаружен.`,
      }), COVERAGE);
    }
    if ($("input[type='password']").length) return failedDiscovery(sourceAccess("needs_authentication", "Банк судебных актов вернул форму входа, а не результат поиска.", { action: "https://office.sud.kz/" }), COVERAGE);
    if ($("#captchaForm, #captchaModalDialog, input[name*='captcha' i]").length) return failedDiscovery(sourceAccess("needs_user_action", "Официальная страница требует CAPTCHA для получения акта; пустой список без проверенного запроса не является отсутствием дел.", { action: SEARCH_URL }), COVERAGE);
    return failedDiscovery(sourceAccess(form.length ? "unsupported" : "error", form.length ? "Форма поиска доступна, но опубликованный контракт разрешенного машинного запроса не подтвержден; ни поиск, ни отсутствие дел не устанавливаются." : "Официальный банк не вернул распознанную форму поиска по БИН; главная страница не принимается за результат.", { action: SEARCH_URL }), COVERAGE);
  },
  async fetch(record: SourceRecord, context?: ConnectorContext): Promise<FetchResult> {
    try {
      const url = directActUrl(record.url);
      if (record.kind !== "court_act") throw new Error("Запись не является конкретным судебным актом.");
      const result = await (context?.http ?? defaultHttpClient).request(url.toString(), { allowedHosts: HOSTS, signal: context?.signal, limits: LIMITS });
      if (result.access.status !== "available" || !result.document) return { access: result.access, record };
      if (!result.document.contentType.includes("pdf") && !Buffer.from(result.document.body.subarray(0, 5)).equals(Buffer.from("%PDF-"))) {
        if (result.document.contentType.includes("html")) {
          const $ = load(decodeText(result.document.body));
          if ($(".g-recaptcha, .h-captcha, #captchaForm, input[name*='captcha' i]").length) return { access: sourceAccess("needs_user_action", "Вместо PDF акта источник требует CAPTCHA.", { action: SEARCH_URL }), record };
          if ($("input[type='password']").length) return { access: sourceAccess("needs_authentication", "Вместо PDF акта источник вернул вход в кабинет.", { action: "https://office.sud.kz/" }), record };
        }
        throw new Error("Официальный URL не вернул PDF судебного акта.");
      }
      const document = { ...result.document, contentType: "application/pdf", headers: Object.fromEntries(Object.entries(result.document.headers).filter(([key]) => ["content-type", "last-modified", "etag", "content-disposition"].includes(key))) };
      return { access: result.access, record, document };
    } catch (error) { return { access: sourceAccess("error", error instanceof Error ? error.message : "Не удалось загрузить официальный акт."), record }; }
  },
  async normalize(fetched, context): Promise<NormalizedSourceRecord> {
    const extracted = await normalizeFetchedDocument("court", fetched, "court_act", context);
    const caseNumber = extracted.text.match(/(?:дело|іс)\s*(?:№|N)\s*([\p{L}\d][\p{L}\d/_.-]{3,100})/iu)?.[1];
    if (!caseNumber) throw new Error("Официальный PDF не содержит извлеченного номера дела; он не принимается за готовый судебный акт.");
    const participants = extracted.participants.map((participant) => ({ ...participant, provenance: { sourceUrl: extracted.url, locator: participant.provenance.locator, ...(participant.name ? { quote: participant.name } : {}), ...(participant.provenance.page ? { page: participant.provenance.page } : {}) } }));
    const fields = [`Номер дела: ${caseNumber}`, ...extracted.dates.map((date) => `Дата: ${date.provenance.quote ?? date.value}`), ...participants.map((participant) => `${participant.role}: ${participant.name ?? ""}${participant.bin ? ` БИН ${participant.bin}` : ""}`)];
    const text = normalizeText(fields.join("\n"));
    const provenance = [{ sourceUrl: extracted.url, locator: "court:case-number", quote: caseNumber }, ...extracted.dates.map((date) => date.provenance), ...participants.map((participant) => participant.provenance)];
    const semantic = { caseNumber, dates: extracted.dates, participants };
    const target = sourceTargetFromRecord(fetched.record);
    return { ...extracted, title: `Дело № ${caseNumber}`, text, pages: [{ number: 1, text, fragments: [{ text, start: 0, end: text.length, locator: "court:corporate-facts" }] }], participants, provenance,
      ...contentHashes(fetched.document!.body, semantic), parserVersion: "court-corporate-facts-1", ...(target ? { identity: matchSourceTarget(text, target, extracted.url) } : {}),
      metadata: { caseNumber, sourceUrl: extracted.url, publicDisplayPermitted: false, publicFactsPermitted: false, coverageComplete: false }, warnings: [...extracted.warnings, ...COVERAGE.limitations] };
  },
};
