import { adapterCapabilities, defaultHttpClient, failedDiscovery, normalizeFetchedDocument, sourceAccess, sourceCoverage } from "../common.js";
import { decodeText, extractHtml } from "../extraction.js";
import { canonicalJson, contentHashes, normalizeText } from "../hash.js";
import { parseSourceDate } from "../facts.js";
import { validatePublicUrl } from "../http.js";
import { matchSourceTarget, sourceTargetFromRecord } from "../entity-match.js";
import type { ConnectorContext, DiscoveryInput, DiscoveryResult, ExtractedPage, FetchResult, NormalizedSourceRecord, Provenance, SourceAdapter, SourceDate, SourceParticipant, SourceRecord, TextFragment } from "../types.js";

const REGISTER_PAGE = "https://khc.kz/ru/equity/uslugi/357/3260/";
const COVERAGE = sourceCoverage("Текущий опубликованный PDF реестра договоров гарантии по строящимся объектам КЖК.", [
  "Гарантия относится только к указанному объекту, очереди или блоку.",
  "Реестр программы не охватывает все стройки Казахстана.", "Цвет строки не превращается в автоматически установленный гарантийный случай.",
]);
export interface GuaranteeRow {
  rowNumber: number;
  contractNumber: string | null;
  contractText: string;
  signedAt: string | null;
  developerName: string | null;
  authorizedCompanyName: string | null;
  projectName: string | null;
  projectDescription: string;
  scope: string | null;
  completionDate: string | null;
  guaranteeCase: "not_extracted";
  status: "extracted" | "needs_review";
  cells: string[];
  fieldProvenance: Record<string, Provenance[]>;
  provenance: Provenance[];
  warnings: string[];
}
export interface GuaranteeExtraction { rows: GuaranteeRow[]; asOf: SourceDate | null; advertisedCount: number | null; missingRowNumbers: number[]; warnings: string[] }

function cellText(fragments: TextFragment[]): string {
  const ordered = fragments.filter((fragment) => fragment.text.trim() && fragment.bounds && fragment.bounds[3] > 0).sort((a, b) => {
    const pageA = Number(a.locator?.match(/^page:(\d+)/)?.[1] ?? 0);
    const pageB = Number(b.locator?.match(/^page:(\d+)/)?.[1] ?? 0);
    return pageA - pageB || (Math.abs(a.bounds![1] - b.bounds![1]) < 2 ? a.bounds![0] - b.bounds![0] : a.bounds![1] - b.bounds![1]);
  });
  let text = "";
  let previous: TextFragment | undefined;
  for (const fragment of ordered) {
    const separator = previous && (previous.locator?.split(":")[1] !== fragment.locator?.split(":")[1] || Math.abs(previous.bounds![1] - fragment.bounds![1]) >= 2) ? "\n" : text && fragment.bounds![0] - (previous!.bounds![0] + previous!.bounds![2]) > 1 ? " " : "";
    text += separator + fragment.text;
    previous = fragment;
  }
  return normalizeText(text);
}

/** Layout profile is selected by actual header text and relative page coordinates, never row prose or a model. */
export function extractGuaranteeRows(pages: ExtractedPage[], sourceUrl: string): GuaranteeExtraction {
  const rows: GuaranteeRow[] = [];
  const warnings: string[] = [];
  const allText = pages.map((page) => page.text).join("\n");
  const asOfMatch = allText.match(/по\s+состоянию\s+на\s+(\d{1,2}\s*\.\s*\d{1,2}\s*\.\s*\d{4})/i);
  const parsedAsOf = asOfMatch ? parseSourceDate(asOfMatch[1]!) : null;
  const asOf: SourceDate | null = parsedAsOf ? { ...parsedAsOf, kind: "as_of", provenance: { sourceUrl, locator: "pdf:register-heading", quote: asOfMatch![0], page: 1 } } : null;
  let headingCount: string | undefined;
  for (const page of pages) {
    const anchor = page.fragments.find((fragment) => fragment.bounds && /Всего/i.test(fragment.text));
    if (!anchor?.bounds) continue;
    const line = page.fragments.filter((fragment) => fragment.bounds && fragment.bounds[3] > 0 &&
      Math.abs(fragment.bounds[1] - anchor.bounds![1]) <= Math.max(1, anchor.bounds![3] * 0.4))
      .sort((a, b) => a.bounds![0] - b.bounds![0]).map((fragment) => fragment.text).join("");
    headingCount = line.match(/Всего\s*договоров\s*:\s*(\d(?:[ \t]*\d)*)/i)?.[1];
    if (headingCount !== undefined) break;
  }
  const countText = headingCount ?? allText.match(/Всего\s+договоров\s*:\s*(\d(?:[ \t]*\d)*)/i)?.[1];
  const countValue = countText === undefined ? null : Number(countText.replace(/[ \t]/g, ""));
  const advertisedCount = countValue !== null && Number.isSafeInteger(countValue) && countValue >= 0 ? countValue : null;
  const pending: { row: GuaranteeRow; cells: TextFragment[][] }[] = [];
  for (const page of pages) {
    const scale = (page.width ?? 792) / 792;
    const located = page.fragments.filter((fragment) => fragment.bounds && fragment.bounds[3] > 0 && fragment.text.trim());
    const hasHeaders = ["НОМЕР", "ЗАСТРОЙЩИК", "НАИМЕНОВАНИЕ", "ПЛОЩАДЬ"].every((header) => located.some((fragment) => fragment.text.toUpperCase().includes(header)));
    if (!hasHeaders || !page.width || page.width < 700 || page.width > 900) {
      warnings.push(`Страница ${page.number}: профиль таблицы не распознан, строки не выдумываются.`);
      continue;
    }
    const cuts = [35, 54.5, 121.5, 178, 270, 345, 473, 509, 554, 586, 739].map((value) => value * scale);
    const headerAnchor = located.find((fragment) => /НОМЕР/.test(fragment.text.toUpperCase()) && fragment.bounds![0] >= cuts[1]! && fragment.bounds![0] < cuts[2]!);
    if (!headerAnchor) { warnings.push(`Страница ${page.number}: не установлена позиция заголовка таблицы.`); continue; }
    const headerBottom = Math.max(...located.filter((fragment) => fragment.bounds![1] >= headerAnchor.bounds![1] - 10 * scale &&
      fragment.bounds![1] <= headerAnchor.bounds![1] + 25 * scale &&
      /НОМЕР|ДОГОВОРА|ПОДПИСАНИЯ|ЗАСТРОЙЩИК|НАИМЕНОВАНИЕ|ПЛОЩАДЬ|ЗАВЕРШЕНИЯ|НОСТЬ|^КВ\.$/.test(fragment.text.toUpperCase()))
      .map((fragment) => fragment.bounds![1] + fragment.bounds![3]));
    const starts = located.filter((fragment) => fragment.bounds![0] >= cuts[5]! && fragment.bounds![0] <= cuts[5]! + 15 * scale &&
      fragment.bounds![1] > headerBottom && /^М?ЖК(?:\s|$)/i.test(fragment.text.trim())).sort((a, b) => a.bounds![1] - b.bounds![1]);
    const body = located.filter((fragment) => fragment.bounds![1] > headerBottom && fragment.bounds![0] >= cuts[0]! && fragment.bounds![0] < cuts[10]!);
    const segments = starts.map((start, index) => ({ top: start.bounds![1] - 2 * scale, bottom: starts[index + 1]?.bounds?.[1] ?? page.height ?? Infinity }));
    if (pending.length && segments.length) {
      const previous = pending[pending.length - 1]!;
      for (const fragment of body.filter((part) => part.bounds![1] < segments[0]!.top)) {
        const column = cuts.findIndex((cut, index) => index < 10 && fragment.bounds![0] >= cut && fragment.bounds![0] < cuts[index + 1]!);
        if (column >= 0) previous.cells[column]!.push(fragment);
      }
      const continuation = body.filter((part) => part.bounds![1] < segments[0]!.top && part.bounds![0] >= cuts[5]! && part.bounds![0] < cuts[6]!);
      if (continuation.length) previous.row.provenance.push({ sourceUrl, page: page.number, locator: `pdf:page:${page.number}:row-continuation`, quote: continuation.map((part) => part.text).join(" ") });
    }
    for (const segment of segments) {
      const parts = body.filter((fragment) => fragment.bounds![1] >= segment.top && fragment.bounds![1] < segment.bottom - 2 * scale);
      const cells: TextFragment[][] = Array.from({ length: 10 }, () => []);
      for (const fragment of parts) {
        const column = cuts.findIndex((cut, index) => index < 10 && fragment.bounds![0] >= cut && fragment.bounds![0] < cuts[index + 1]!);
        if (column >= 0) cells[column]!.push(fragment);
      }
      const ordinal = cellText(cells[0]!).replace(/[ \t]/g, "");
      if (!/^\d{1,4}$/.test(ordinal)) { warnings.push(`Страница ${page.number}: у строки не извлечен однозначный номер, требуется проверка оригинала.`); continue; }
      const row: GuaranteeRow = { rowNumber: Number(ordinal), contractNumber: null, contractText: "", signedAt: null, developerName: null,
        authorizedCompanyName: null, projectName: null, projectDescription: "", scope: null, completionDate: null, guaranteeCase: "not_extracted", status: "needs_review",
        cells: [], fieldProvenance: {}, provenance: [{ sourceUrl, page: page.number, locator: `pdf:page:${page.number}:row:${ordinal}`, bounds: [cuts[0]!, segment.top, cuts[10]! - cuts[0]!, segment.bottom - segment.top] }], warnings: [] };
      pending.push({ row, cells });
    }
  }
  for (const { row, cells } of pending) {
    row.cells = cells.map(cellText);
    const fields = ["rowNumber", "contractNumber", "signedAt", "developerName", "authorizedCompanyName", "projectDescription", "floors", "area", "apartments", "completionDate"];
    for (const [index, fragments] of cells.entries()) {
      const byPage = new Map<number, TextFragment[]>();
      for (const fragment of fragments) {
        const page = Number(fragment.locator?.match(/^page:(\d+)/)?.[1] ?? row.provenance[0]!.page);
        const group = byPage.get(page) ?? [];
        group.push(fragment);
        byPage.set(page, group);
      }
      row.fieldProvenance[fields[index]!] = [...byPage].map(([page, parts]) => ({
        sourceUrl, page, locator: `pdf:page:${page}:row:${row.rowNumber}:column:${index}`, quote: cellText(parts),
      }));
    }
    row.contractText = row.cells[1]!;
    row.contractNumber = row.contractText.match(/ДПГ\s*-?\s*\d[\d\s/-]*\/\s*\d+/i)?.[0].replace(/\s+/g, "") ?? null;
    row.signedAt = parseSourceDate(row.cells[2]!.replace(/\s+/g, " "))?.value ?? null;
    row.completionDate = parseSourceDate(row.cells[9]!.replace(/\s+/g, " "))?.value ?? null;
    row.developerName = normalizeText(row.cells[3]!.replace(/\n/g, " ")) || null;
    row.authorizedCompanyName = normalizeText(row.cells[4]!.replace(/\n/g, " ")) || null;
    row.projectDescription = row.cells[5]!;
    row.projectName = row.projectDescription.split("\n")[0] || null;
    row.scope = /очеред|блок|пятн|кезек/i.test(row.projectDescription) ? row.projectDescription : null;
    row.status = row.contractNumber && row.signedAt && row.completionDate && row.developerName && row.authorizedCompanyName && row.projectName ? "extracted" : "needs_review";
    if (row.status === "needs_review") row.warnings.push("Один или несколько обязательных столбцов не извлечены; автоматическое подтверждение не выполняется.");
    row.provenance[0]!.quote = row.cells.join("\n");
    rows.push(row);
  }
  const seen = new Set<number>();
  for (const row of rows) { if (seen.has(row.rowNumber)) { row.status = "needs_review"; row.warnings.push("Номер строки повторяется в извлечении."); } seen.add(row.rowNumber); }
  const missingRowNumbers = advertisedCount !== null && advertisedCount <= 10_000 ?
    Array.from({ length: advertisedCount }, (_unused, index) => index + 1).filter((number) => !seen.has(number)) : [];
  if (missingRowNumbers.length) warnings.push(`В извлеченном исходном PDF не обнаружены строки с номерами: ${missingRowNumbers.join(", ")}. Пропуски не заполняются.`);
  if (advertisedCount !== null && rows.length !== advertisedCount) warnings.push(`В заголовке указано ${advertisedCount} договоров, извлечено ${rows.length} строк. Полнота не подтверждена.`);
  if (!rows.length) warnings.push("Строки реестра не извлечены; отсутствие гарантии по этому результату устанавливать нельзя.");
  if (!asOf) warnings.push("Дата состояния реестра не установлена; дата загрузки не подставляется вместо нее.");
  return { rows, asOf, advertisedCount, missingRowNumbers, warnings };
}

export const khcGuaranteeAdapter: SourceAdapter = {
  id: "khc-guarantee-register", name: "КЖК, актуальный реестр гарантий",
  capabilities: adapterCapabilities({ transports: ["html", "pdf", "http"], discovery: true, access: "public", coverage: COVERAGE.description,
    rights: { status: "official_documents", note: "Хранить официальный URL, редакцию, дату состояния и исходный файл." }, limitations: COVERAGE.limitations }),
  async discover(input: DiscoveryInput = {}, context?: ConnectorContext): Promise<DiscoveryResult> {
    const result = await (context?.http ?? defaultHttpClient).request(REGISTER_PAGE, { allowedHosts: ["khc.kz", "www.khc.kz"], acceptedMediaTypes: ["text/html"], signal: context?.signal });
    if (!result.document || result.access.status !== "available") return failedDiscovery(result.access, COVERAGE);
    const html = extractHtml(decodeText(result.document.body), result.document.url);
    const links = html.links.filter((link) => /\.pdf(?:$|[?#])/i.test(link.url) && /реестр.*(?:договор|гаранти)/i.test(link.text) && !/завершен/i.test(link.text));
    const unique = [...new Map(links.map((link) => [link.url, link])).values()];
    if (unique.length !== 1) return failedDiscovery(sourceAccess("error", unique.length ? "Найдено несколько подходящих PDF; актуальный реестр неоднозначен." : "На странице не найдена ссылка PDF актуального реестра гарантий."), COVERAGE);
    const link = unique[0]!;
    try { validatePublicUrl(link.url, ["khc.kz", "www.khc.kz"]); }
    catch (error) { return failedDiscovery(sourceAccess("error", error instanceof Error ? error.message : "Недопустимая ссылка реестра."), COVERAGE); }
    return { access: result.access, records: [{ externalId: "current-construction-guarantee-register", url: link.url, title: link.text, kind: "document",
      data: { discoveredOn: REGISTER_PAGE, locator: link.locator, discoveredAt: result.document.fetchedAt, target: input.target } }], coverage: COVERAGE };
  },
  async fetch(record: SourceRecord, context?: ConnectorContext): Promise<FetchResult> {
    // Rediscovery is deliberate: a scheduled record may retain yesterday's PDF URL.
    const discovery = await this.discover({}, context);
    if (discovery.access.status !== "available" || !discovery.records[0]) return { access: discovery.access, record };
    const current = discovery.records[0];
    const result = await (context?.http ?? defaultHttpClient).request(current.url, { allowedHosts: ["khc.kz", "www.khc.kz"], acceptedMediaTypes: ["application/pdf", "application/octet-stream"], signal: context?.signal });
    if (result.document) result.document.contentType = "application/pdf";
    return { ...result, record: { ...current, data: { ...current.data, target: record.data?.target } } };
  },
  async normalize(fetched: FetchResult, context?: ConnectorContext): Promise<NormalizedSourceRecord> {
    const normalized = await normalizeFetchedDocument("khc-guarantee-register", fetched, "document", context);
    const parsed = extractGuaranteeRows(normalized.pages, fetched.document!.url);
    const target = sourceTargetFromRecord(fetched.record);
    const matchedRows = target ? parsed.rows.map((row) => ({ row, identity: matchSourceTarget(row.cells.join("\n"), target, fetched.document!.url) })) : [];
    const selectedMatches = matchedRows.filter(({ identity }) => identity.status === "matched");
    const rows = target ? selectedMatches.map(({ row }) => row) : parsed.rows;
    if (target) normalized.identity = selectedMatches[0]?.identity ?? {
      status: matchedRows.some(({ identity }) => identity.status === "ambiguous") ? "ambiguous" : "unrelated",
      subject: null, method: "programmatic", evidence: [],
      reasons: ["Отдельная строка опубликованного реестра не сопоставлена с заданным объектом; отсутствие гарантии не устанавливается."],
    };
    const participants: SourceParticipant[] = rows.flatMap((row) => [
      { name: row.developerName, bin: null, role: "developer", provenance: row.fieldProvenance.developerName?.[0] ?? row.provenance[0]! },
      { name: row.authorizedCompanyName, bin: null, role: "authorized_company", provenance: row.fieldProvenance.authorizedCompanyName?.[0] ?? row.provenance[0]! },
    ]).filter((participant) => participant.name);
    normalized.dates = [...(parsed.asOf ? [parsed.asOf] : []), ...rows.flatMap((row): SourceDate[] => [
      ...(row.signedAt ? [{ kind: "signed_at", value: row.signedAt, precision: "day" as const, timeZone: null, provenance: row.fieldProvenance.signedAt?.[0] ?? row.provenance[0]! }] : []),
      ...(row.completionDate ? [{ kind: "planned_completion", value: row.completionDate, precision: "day" as const, timeZone: null, provenance: row.fieldProvenance.completionDate?.[0] ?? row.provenance[0]! }] : []),
    ])];
    normalized.text = [normalized.title, parsed.asOf?.provenance.quote, ...rows.map((row) => row.cells.join("\n"))].filter(Boolean).join("\n\n");
    normalized.pages = rows.length ? rows.map((row) => {
      const text = row.cells.join("\n");
      return { number: row.provenance[0]!.page ?? 1, text,
        fragments: [{ text, start: 0, end: text.length, locator: row.provenance[0]!.locator }] };
    }) : [{ number: 1, text: normalized.text, fragments: [{ text: normalized.text, start: 0, end: normalized.text.length, locator: "pdf:register-heading" }] }];
    normalized.provenance = [...(parsed.asOf ? [parsed.asOf.provenance] : []), ...rows.flatMap((row) => Object.values(row.fieldProvenance).flat())];
    normalized.participants = participants;
    normalized.metadata = { ...normalized.metadata, rows, asOf: parsed.asOf, advertisedCount: parsed.advertisedCount,
      extractedRowCount: parsed.rows.length, selectedRowCount: rows.length, targetFiltered: Boolean(target),
      missingRowNumbers: parsed.missingRowNumbers, registerPageUrl: REGISTER_PAGE, complete: false,
      parserRowsComplete: parsed.rows.length > 0 && parsed.rows.every((row) => row.status === "extracted") && new Set(parsed.rows.map((row) => row.rowNumber)).size === parsed.rows.length,
      declaredCountMatches: parsed.advertisedCount !== null && parsed.rows.length === parsed.advertisedCount,
      publicFactsPermitted: Boolean(target) && rows.length > 0, publicFactsBasis: `${REGISTER_PAGE} — официальный опубликованный КЖК реестр договоров гарантии; разрешена только фактическая проекция сопоставленных целевых строк: поля договоров, организаций, объектов и дат, не копия оформления или всего реестра. Статьи 6(4), 8(1), 8(4): https://adilet.zan.kz/rus/docs/Z960000006_`,
      rawPublicDisplay: false };
    const semantic = { asOf: parsed.asOf?.value ?? null, advertisedCount: parsed.advertisedCount, rows: rows.map(({ rowNumber, cells }) => ({ rowNumber, cells })),
      targetProjectId: target?.projectId ?? null, targetCompanyId: target?.companyId ?? null,
      textWhenUnparsed: parsed.rows.length ? null : normalizeText(normalized.text) };
    Object.assign(normalized, contentHashes(fetched.document!.body, { ...semantic, parser: "khc-table-3" }));
    normalized.parserVersion = "khc-table-3";
    if (!parsed.rows.length || parsed.rows.some((row) => row.status === "needs_review") ||
      parsed.advertisedCount !== null && parsed.rows.length !== parsed.advertisedCount) {
      normalized.extractionStatus = normalized.extractionStatus === "needs_ocr" ? "needs_ocr" : "partial";
    }
    normalized.warnings.push(...parsed.warnings, ...COVERAGE.limitations);
    normalized.provenance.push({ sourceUrl: REGISTER_PAGE, locator: String(fetched.record.data?.locator ?? "html:register-pdf-link"), quote: canonicalJson({ pdf: fetched.document!.url }) });
    return normalized;
  },
};
