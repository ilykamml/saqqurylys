import { load } from "cheerio";
import { adapterCapabilities, defaultHttpClient, failedDiscovery, normalizeFetchedDocument, sourceAccess, sourceCoverage } from "../common.js";
import { DOCUMENT_CAPTURE_TIMEOUT_MS, isPdfDocument, MAX_DOCUMENT_BYTES } from "../documents.js";
import { matchSourceTarget, projectSearchName, sourceTargetFromRecord } from "../entity-match.js";
import { decodeText, extractHtml } from "../extraction.js";
import { parseSourceDate } from "../facts.js";
import { contentHashes, normalizeText, sha256 } from "../hash.js";
import { validatePublicUrl } from "../http.js";
import { extractKhcEngineeringProgress, extractProgressMeasurements, progressFactsProjection } from "../progress-facts.js";
import type { ConnectorContext, DiscoveryInput, DiscoveryResult, FetchedDocument, FetchResult, Provenance, SourceAdapter, SourceRecord } from "../types.js";

const HOSTS = ["khc.kz", "www.khc.kz"];
const CATALOG = "https://khc.kz/ru/engineering-otchet/";
const COVERAGE = sourceCoverage("Целевой объект опубликованного каталога инжиниринговых отчетов КЖК: каталог региона → объект → ежемесячный отчет → исходный PDF.", [
  "ВКО имеет внешний код каталога city=40; внутренний идентификатор региона не подставляется вместо него.",
  "Каталог охватывает только опубликованные отчеты по объектам гарантии КЖК, не все стройки региона.",
  "Разделы блоков и неуточненный раздел сохраняются отдельно; одно название и один месяц не делают их одним отчетом.",
  "План, накопленный факт СМР и факт СМР+Прочее — разные показатели. Получение PDF не устанавливает R5 и не разрешает публикацию исходника.",
]);
interface Link { url: string; text: string; locator: string }
interface CaptureLineage { url: string; requestedUrl: string; fetchedAt: string; rawHash: string; link: Link }
interface ReportCandidate {
  url: string;
  reportId: string;
  sectionTitle: string;
  sectionProvenance: Provenance;
  sectionKey: string;
  periodLabel: string;
  period: string | null;
  link: Link;
}
export interface KhcEngineeringPublication {
  cityId: string;
  objectId: string;
  reportId: string;
  projectTitle: string;
  sectionTitle: string;
  sectionKey: string;
  sectionProvenance: Provenance;
  periodLabel: string;
  period: string | null;
  chain: { catalog: CaptureLineage; project: CaptureLineage; report: CaptureLineage };
}

function engineeringUrl(value: string, kind: "project" | "report" | "pdf", cityId: string): URL {
  const url = validatePublicUrl(value, HOSTS);
  const pattern = kind === "project" ? /^\/ru\/engineering-otchet\/\d+\/$/u : kind === "report" ? /^\/ru\/engineering-otchet\/\d+\/\d+\/$/u : /^\/upload\/iblock\/[^/]+\/[^/]+\.pdf$/iu;
  if (url.protocol !== "https:" || !pattern.test(url.pathname) || url.hash || kind !== "pdf" && (url.searchParams.getAll("city").length !== 1 || url.searchParams.get("city") !== cityId)) {
    throw new Error("Ссылка не соответствует нативному каталогу, отчету или PDF КЖК выбранного региона.");
  }
  return url;
}

async function acquireHtml(url: string, context?: ConnectorContext) {
  validatePublicUrl(url, HOSTS);
  const result = await (context?.http ?? defaultHttpClient).request(url, { allowedHosts: HOSTS, acceptedMediaTypes: ["text/html", "application/xhtml+xml"], signal: context?.signal });
  if (result.document) validatePublicUrl(result.document.url, HOSTS);
  return result;
}

function lineage(document: FetchedDocument, link: Link): CaptureLineage {
  return { url: document.url, requestedUrl: document.requestedUrl, fetchedAt: document.fetchedAt, rawHash: sha256(document.body), link };
}

/** Actual DOM section ownership is retained; heading proximity or a repeated month label is not a block mapping. */
function projectReports(html: string, sourceUrl: string, objectId: string, cityId: string): ReportCandidate[] {
  const $ = load(html);
  const reports: ReportCandidate[] = [];
  const seen = new Set<string>();
  $(".engineering-sections__item").each((sectionIndex, node) => {
    const section = $(node);
    const sectionTitle = normalizeText(section.find(".engineering-sections__title").first().text());
    if (!sectionTitle) return;
    const sectionKey = sha256(sectionTitle).slice(0, 16);
    section.find("a[href]").each((linkIndex, anchor) => {
      const element = $(anchor);
      const periodLabel = normalizeText(element.text());
      if (!/Отчет\s+инжиниринговой\s+компании\s+за/iu.test(periodLabel)) return;
      try {
        const url = engineeringUrl(new URL(element.attr("href")!, sourceUrl).toString(), "report", cityId);
        const ids = url.pathname.match(/^\/ru\/engineering-otchet\/(\d+)\/(\d+)\/$/u)!;
        if (ids[1] !== objectId) return;
        const key = `${sectionKey}:${url.toString()}`;
        if (seen.has(key)) return;
        seen.add(key);
        const month = /\sза\s+(.+?)\s+(?:года|год)\s*$/iu.exec(periodLabel)?.[1];
        const period = month ? parseSourceDate(month) : null;
        const locator = `html:.engineering-sections__item:${sectionIndex}:a:${linkIndex}`;
        reports.push({ url: url.toString(), reportId: ids[2]!, sectionTitle, sectionKey, periodLabel, period: period?.precision === "month" ? period.value : null,
          sectionProvenance: { sourceUrl, locator: `html:.engineering-sections__item:${sectionIndex}:.engineering-sections__title`, quote: sectionTitle },
          link: { url: url.toString(), text: periodLabel, locator } });
      } catch { /* Non-report/external links are not candidates and never fetched. */ }
    });
  });
  const groups = [...new Set(reports.map(report => report.sectionKey))].map(key => reports.filter(report => report.sectionKey === key)
    .sort((left, right) => (right.period ?? "").localeCompare(left.period ?? "") || Number(right.reportId) - Number(left.reportId)));
  // First current report from each exact section, then older reports with a cursor, rather than exhaustively walking an archive.
  const ordered: ReportCandidate[] = [];
  for (let index = 0; index < Math.max(0, ...groups.map(group => group.length)); index++) {
    for (const group of groups) if (group[index]) ordered.push(group[index]!);
  }
  return ordered;
}

function publicationFromRecord(record: SourceRecord): KhcEngineeringPublication | null {
  const value = record.data?.engineeringPublication;
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const publication = value as KhcEngineeringPublication;
  if (typeof publication.cityId !== "string" || !/^\d{1,4}$/u.test(publication.cityId) || typeof publication.objectId !== "string" || !/^\d+$/u.test(publication.objectId) ||
    typeof publication.reportId !== "string" || !/^\d+$/u.test(publication.reportId) || typeof publication.sectionTitle !== "string" || !publication.sectionTitle.trim() ||
    !publication.chain?.catalog?.rawHash || !publication.chain?.project?.rawHash || !publication.chain?.report?.rawHash) return null;
  const project = engineeringUrl(publication.chain.catalog.link.url, "project", publication.cityId);
  const report = engineeringUrl(publication.chain.project.link.url, "report", publication.cityId);
  const pdf = engineeringUrl(publication.chain.report.link.url, "pdf", publication.cityId);
  if (project.pathname !== `/ru/engineering-otchet/${publication.objectId}/` ||
    report.pathname !== `/ru/engineering-otchet/${publication.objectId}/${publication.reportId}/` || pdf.href !== engineeringUrl(record.url, "pdf", publication.cityId).href) return null;
  return publication;
}

export const khcEngineeringAdapter: SourceAdapter = {
  id: "khc-progress", name: "КЖК, отчеты инжиниринговых компаний",
  capabilities: adapterCapabilities({ transports: ["http", "html", "pdf"], discovery: true, access: "public", coverage: COVERAGE.description,
    rights: { status: "official_documents", note: "Публично — только ограниченная фактическая проекция с исходными страницами и локаторами. Исходный PDF, фотографии, персональные данные и полный текст не публикуются автоматически." }, limitations: COVERAGE.limitations }),
  async discover(input: DiscoveryInput = {}, context?: ConnectorContext): Promise<DiscoveryResult> {
    const external = input.externalIds?.["khc-progress"] ?? input.region?.externalIds?.["khc-progress"] ?? context?.settings?.externalCityId;
    const cityId = typeof external === "number" && Number.isSafeInteger(external) ? String(external) : typeof external === "string" ? external : "";
    if (!/^\d{1,4}$/u.test(cityId)) return failedDiscovery(sourceAccess("needs_configuration", "Нужен явный внешний city источника khc-progress (ВКО:40), а не внутренний код региона."), COVERAGE);
    const target = input.target;
    const names = [target?.projectName, ...(target?.projectAliases ?? [])].filter((name): name is string => Boolean(name?.trim())).map(projectSearchName);
    if (!target?.projectId || !names.length) return failedDiscovery(sourceAccess("needs_configuration", "Нужен один целевой подтверждаемый объект и его исходные названия и алиасы; обход всего каталога не выполняется."), COVERAGE);
    if (input.limit !== undefined && (!Number.isSafeInteger(input.limit) || input.limit < 1)) return failedDiscovery(sourceAccess("error", "Лимит отчетов должен быть положительным целым числом."), COVERAGE);
    const limit = Math.min(6, input.limit ?? 3);
    let offset = 0;
    let priorFingerprint: string | undefined;
    if (input.cursor) {
      try {
        const cursor = JSON.parse(Buffer.from(input.cursor, "base64url").toString("utf8")) as { offset?: unknown; fingerprint?: unknown };
        if (!Number.isSafeInteger(cursor.offset) || (cursor.offset as number) < 0 || typeof cursor.fingerprint !== "string") throw new Error("invalid cursor");
        offset = cursor.offset as number; priorFingerprint = cursor.fingerprint;
      } catch { return failedDiscovery(sourceAccess("error", "Курсор отчетов КЖК недействителен."), COVERAGE); }
    }
    const catalogUrl = `${CATALOG}?city=${cityId}`;
    const catalog = await acquireHtml(catalogUrl, context);
    if (!catalog.document || catalog.access.status !== "available") return failedDiscovery(catalog.access, COVERAGE);
    const $ = load(decodeText(catalog.document.body));
    const candidates: { objectId: string; title: string; link: Link }[] = [];
    const seen = new Set<string>();
    $("a.section-item[href]").each((index, node) => {
      const element = $(node);
      const title = normalizeText(element.find(".section-item__name").first().text());
      const name = projectSearchName(title).normalize("NFKC").toLowerCase().replace(/ё/gu, "е");
      const matches = names.some(value => {
        const alias = value.normalize("NFKC").toLowerCase().replace(/ё/gu, "е");
        return alias.length >= 3 && (` ${name.replace(/[^\p{L}\p{N}]+/gu, " ").trim()} `).includes(` ${alias.replace(/[^\p{L}\p{N}]+/gu, " ").trim()} `);
      });
      if (!matches) return;
      try {
        const url = engineeringUrl(new URL(element.attr("href")!, catalog.document!.url).toString(), "project", cityId);
        const objectId = /\/(\d+)\/$/u.exec(url.pathname)![1]!;
        if (seen.has(objectId)) return;
        seen.add(objectId);
        candidates.push({ objectId, title, link: { url: url.toString(), text: title, locator: `html:a.section-item:${index}` } });
      } catch { /* Invalid catalog destinations never enter the bounded traversal. */ }
    });
    if (candidates.length !== 1) return failedDiscovery(sourceAccess(candidates.length ? "needs_user_action" : "no_coverage", candidates.length ?
      "Несколько карточек КЖК совпадают с целевым названием; произвольный выбор объекта не выполняется." : "В этом региональном каталоге КЖК не найдена единственная целевая карточка. Это не отсутствие стройки, гарантии или риска."), COVERAGE);
    const project = candidates[0]!;
    const projectPage = await acquireHtml(project.link.url, context);
    if (!projectPage.document || projectPage.access.status !== "available") return failedDiscovery(projectPage.access, COVERAGE);
    engineeringUrl(projectPage.document.url, "project", cityId);
    const reports = projectReports(decodeText(projectPage.document.body), projectPage.document.url, project.objectId, cityId);
    if (!reports.length) return failedDiscovery(sourceAccess("unsupported", "Нативные разделы ежемесячных отчетов КЖК не прочитаны; дата, блок и PDF не угадываются."), COVERAGE);
    const fingerprint = sha256(JSON.stringify({ cityId, objectId: project.objectId, reports: reports.map(report => [report.sectionKey, report.reportId, report.url]) }));
    if (priorFingerprint && priorFingerprint !== fingerprint) return failedDiscovery(sourceAccess("needs_user_action", "Каталог отчетов изменился; требуется начать чтение актуальных разделов без старого курсора."), COVERAGE);
    const records: SourceRecord[] = [];
    let failure: DiscoveryResult["access"] | undefined;
    for (const report of reports.slice(offset, offset + limit)) {
      const response = await acquireHtml(report.url, context);
      if (!response.document || response.access.status !== "available") { failure ??= response.access; continue; }
      engineeringUrl(response.document.url, "report", cityId);
      const links = extractHtml(decodeText(response.document.body), response.document.url).links;
      const pdfs = new Map<string, Link>();
      for (const link of links) {
        try { const url = engineeringUrl(link.url, "pdf", cityId).toString(); if (!pdfs.has(url)) pdfs.set(url, { ...link, url }); }
        catch { /* Only real same-host PDF destinations are allowed; image/gallery links are not evidence. */ }
      }
      if (pdfs.size !== 1) { failure ??= sourceAccess("unsupported", pdfs.size ? "В месячном отчете несколько разных PDF; нужный документ неоднозначен." : "В месячном отчете нет однозначной ссылки исходного PDF."); continue; }
      const pdf = [...pdfs.values()][0]!;
      const engineeringPublication: KhcEngineeringPublication = { cityId, objectId: project.objectId, reportId: report.reportId, projectTitle: project.title,
        sectionTitle: report.sectionTitle, sectionKey: report.sectionKey, sectionProvenance: report.sectionProvenance, periodLabel: report.periodLabel, period: report.period,
        chain: { catalog: lineage(catalog.document, project.link), project: lineage(projectPage.document, report.link), report: lineage(response.document, pdf) } };
      records.push({ externalId: `khc:${cityId}:${project.objectId}:${report.sectionKey}:${report.reportId}`, url: pdf.url,
        title: `${report.sectionTitle} — ${report.periodLabel}`, kind: "document", data: { target, engineeringPublication } });
    }
    const nextOffset = offset + Math.min(limit, Math.max(0, reports.length - offset));
    return { access: failure ?? sourceAccess("available", `Найдено ${records.length} исходных PDF целевых ежемесячных отчетов; разделы и отчетные периоды сохранены отдельно.`), records, coverage: COVERAGE,
      ...(nextOffset < reports.length ? { nextCursor: Buffer.from(JSON.stringify({ offset: nextOffset, fingerprint })).toString("base64url") } : {}) };
  },
  async fetch(record: SourceRecord, context?: ConnectorContext): Promise<FetchResult> {
    const publication = publicationFromRecord(record);
    if (!publication) return { record, access: sourceAccess("error", "Нет сохраненной нативной цепочки каталог → объект → отчет → PDF. Прямая подстановка URL не заменяет обнаружение.") };
    const response = await (context?.http ?? defaultHttpClient).request(record.url, { allowedHosts: HOSTS, acceptedMediaTypes: ["application/pdf", "application/octet-stream"],
      documentMaxBytes: MAX_DOCUMENT_BYTES, limits: { timeoutMs: DOCUMENT_CAPTURE_TIMEOUT_MS }, signal: context?.signal });
    if (response.access.status !== "available" || !response.document) return { ...response, record };
    engineeringUrl(response.document.url, "pdf", publication.cityId);
    if (!isPdfDocument(response.document)) return { record, access: sourceAccess("unsupported", "Ссылка отчета не вернула PDF с правильной сигнатурой; страница HTML или просмотрщик не считаются инженерным отчетом.") };
    return { ...response, record, document: { ...response.document, contentType: "application/pdf" } };
  },
  async normalize(fetched: FetchResult, context?: ConnectorContext) {
    const publication = publicationFromRecord(fetched.record);
    if (!publication) throw new Error("Engineering publication lineage is absent");
    const normalized = await normalizeFetchedDocument("khc-progress", fetched, "document", context);
    const extracted = extractKhcEngineeringProgress(normalized.pages, fetched.document!.url);
    const statements = extractProgressMeasurements({ sourceUrl: fetched.document!.url, pages: normalized.pages });
    const measurements = [...extracted.measurements, ...statements];
    const target = sourceTargetFromRecord(fetched.record);
    if (target) normalized.identity = matchSourceTarget(normalized.text, target, fetched.document!.url);
    if (extracted.reportingPeriod) {
      normalized.dates.push({ kind: "monitoring_period_start", value: extracted.reportingPeriod.from, precision: "day", timeZone: null, provenance: extracted.reportingPeriod.provenance[0]! },
        { kind: "measurement_cutoff", value: extracted.reportingPeriod.through, precision: "day", timeZone: null, provenance: extracted.reportingPeriod.provenance[0]! });
    }
    const selectedPeriod = extracted.reportingPeriod?.through.slice(0, 7);
    if (publication.period && selectedPeriod && publication.period !== selectedPeriod) {
      extracted.warnings.push("Месяц ссылки и явно указанный период PDF расходятся; исходные даты сохраняются, сопоставимость не подтверждена.");
      extracted.status = "partial";
    }
    normalized.metadata = { ...normalized.metadata, ...progressFactsProjection({ sourceUrl: fetched.document!.url, measurements }), engineeringPublication: publication,
      progressExtractionStatus: extracted.status, reportingPeriod: extracted.reportingPeriod, sourcePeriodMatchesLink: !publication.period || !selectedPeriod ? null : publication.period === selectedPeriod,
      complete: false, rawPublicDisplay: false };
    normalized.provenance.push(...measurements.flatMap(measurement => Object.values(measurement.provenance).flat()), publication.sectionProvenance,
      ...Object.values(publication.chain).map(capture => ({ sourceUrl: capture.url, locator: capture.link.locator, quote: capture.link.text })));
    normalized.parserVersion = `${normalized.parserVersion}/khc-progress-1`;
    if (extracted.status !== "ready") normalized.extractionStatus = normalized.extractionStatus === "needs_ocr" || extracted.status === "needs_ocr" ? "needs_ocr" : "partial";
    normalized.warnings.push(...extracted.warnings, ...COVERAGE.limitations);
    const semantic = { sectionTitle: publication.sectionTitle, periodLabel: publication.periodLabel, period: extracted.reportingPeriod && { from: extracted.reportingPeriod.from, through: extracted.reportingPeriod.through },
      measurements, parser: normalized.parserVersion, targetProjectId: target?.projectId ?? null };
    Object.assign(normalized, contentHashes(fetched.document!.body, semantic));
    return normalized;
  },
};
