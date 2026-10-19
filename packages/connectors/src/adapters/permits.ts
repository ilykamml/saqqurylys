import { createHash, randomUUID } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { load, type Cheerio, type CheerioAPI } from "cheerio";
import { MAX_DOCUMENT_BYTES, isPdfDocument } from "../documents.js";
import type { AnyNode } from "domhandler";
import { adapterCapabilities, defaultHttpClient, failedDiscovery, normalizeFetchedDocument, parseJsonDocument, sourceAccess, sourceCoverage } from "../common.js";
import { decodeText } from "../extraction.js";
import { parseSourceDate } from "../facts.js";
import { contentHashes, normalizeText, sha256 } from "../hash.js";
import { matchSourceTarget, sourceTargetFromRecord } from "../entity-match.js";
import { validatePublicUrl } from "../http.js";
import { legalNameKey } from "../legal-identity.js";
import type { ConnectorContext, DiscoveryInput, DiscoveryResult, FetchResult, FetchedDocument, HttpResult, NormalizedSourceRecord, Provenance, SourceAccess, SourceAdapter, SourceDate, SourceParticipant, SourceRecord, SourceTarget } from "../types.js";
const MIO_DATASET_ID = "magda-ds-b80110e9-218a-42ba-b8c8-01fa5e4c82c8";
const MIO_DATASET_PAGE = `https://ashyq.data.gov.kz/dataset/${MIO_DATASET_ID}`;
const MIO_METADATA_URL = `https://ashyq.data.gov.kz/api/v0/registry/records/${MIO_DATASET_ID}?aspect=dataset-distributions&dereference=true`;
// Follow the official distribution URL. A 200 HTML SPA shell on the portal domain is not a CSV proxy.
const MIO_CSV_URL = `https://magda-minio-web.data.gov.kz/magda-datasets/miir_kazreestr_du_objects/${encodeURIComponent("Объекты с долевым участием в жилищном строительстве.csv")}`;
const MIO_FIELDS = ["id", "object_name", "builder_name", "auth_org_name", "address_name", "date_start", "date_end", "number", "time_modif", "sdu_load_date"] as const;
const MIO_COVERAGE = sourceCoverage("Официальный открытый срез Казреестра «Долевое участие в жилищном строительстве» в Ashyq Data; не транзакционная база личного кабинета.", [
  "Срез содержит опубликованные разрешения/гарантии; дата sdu_load_date не является датой проверки действительности разрешения.",
  "Отсутствие объекта в срезе не устанавливает отсутствие разрешения; БИН и файлы разрешений в этой публикации не представлены.",
]);
const EQ_API = "https://registry.m10s.equrylys.app";
const EQ_COVERAGE = sourceCoverage("Институциональные карточки организаций публичного реестра eQurylys по точному БИН.", [
  "Наличие организации в реестре не заменяет проверку строительной лицензии или разрешения конкретного объекта.",
  "Персональные данные инженерного персонала, сертификаты сотрудников и XML-подписи не собираются.",
]);
const ELICENSE_SEARCH = "https://elicense.kz/LicensingContent/SimpleSearchLicense?lang=ru";
const ELICENSE_COVERAGE = sourceCoverage("Официальный поиск разрешений E-License по БИН через документированный интеграционный сервис и PDF по DocumentGuid.", [
  "Для машинного доступа требуются операторский адрес ШЭП, идентификатор отправителя, пароль, NCANode и параметры FileData; публичный веб-поиск по-прежнему защищен CAPTCHA.",
  "Автономный результат связывается только с компанией по точному БИН из ответа; PDF не подтверждает право публикации его полного текста или персональных данных.",
]);
const JSON_TYPES = ["application/json", "application/problem+json"];

function object(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}
function string(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? normalizeText(value) : typeof value === "number" && Number.isFinite(value) ? String(value) : null;
}
function folded(value: string): string { return value.normalize("NFKC").toLowerCase().replace(/ё/g, "е").replace(/[^\p{L}\p{N}]+/gu, " ").trim(); }
function offset(input: DiscoveryInput): number {
  const value = Number(input.cursor ?? 0);
  if (!Number.isSafeInteger(value) || value < 0 || value > 100_000) throw new Error("Некорректный курсор источника.");
  return value;
}
function boundedLimit(input: DiscoveryInput): number { return Math.min(100, Math.max(1, input.limit ?? 5)); }
const ELICENSE_SYNC_NS = "http://bip.bee.kz/SyncChannel/v10/Types";
const ELICENSE_SEARCH_NS = "http://integration.elicense.kz/CustomServices/Egov/EgovLicenseSearchService";
const ELICENSE_FILE_NS = "http://integration.elicense.kz/FileData";
const ELICENSE_PASSPORT_URL = "https://sb.egov.kz/services/passport/MIND-S-0062";
const ELICENSE_PAGE_SIZE = 50;
const MAX_NCANODE_P12_BYTES = 16 * 1024 * 1024;
const MAX_NCANODE_RESPONSE_BYTES = 32 * 1024 * 1024;
const MAX_ELICENSE_SOAP_BYTES = 30 * 1024 * 1024;
const ELICENSE_XML_TYPES = ["application/soap+xml", "application/xml", "text/xml"];
interface ELicenseConfig {
  soapEndpoint: string;
  signerUrl: string;
  senderId: string;
  senderPassword: string;
  p12File: string;
  p12Password: string;
  fileDataServiceId: string;
  fileDataSessionId: string;
}
interface ELicenseCursor { binIndex: number; pageIndex: number; totalCount?: number }
interface ELicenseAttachment {
  number: string | null;
  globalUniqueNumber: string | null;
  issueDate: string | null;
  validityStartDate: string | null;
  validityEndDate: string | null;
  productionBaseRu: string | null;
  productionBaseKz: string | null;
  licensorBin: string | null;
  licensorNameRu: string | null;
  statusCode: string | null;
  statusNameRu: string | null;
  subTypes: { code: string | null; nameRu: string | null; nameKz: string | null; nameEn: string | null }[];
}
interface ELicenseFields {
  iinBin: string | null;
  series: string | null;
  number: string | null;
  globalUniqueNumber: string | null;
  nikadNumber: string | null;
  reqNikadNumber: string | null;
  dateIssue: string | null;
  validityStartDate: string | null;
  validityEndDate: string | null;
  licensorBin: string | null;
  licensorNameRu: string | null;
  licensorNameKz: string | null;
  serviceCode: string | null;
  serviceNameRu: string | null;
  statusCode: string | null;
  statusNameRu: string | null;
  statusNameKz: string | null;
  objectAddressRu: string | null;
  objectAddressKz: string | null;
  documentType: string | null;
  documentGuids: string[];
  attachments: ELicenseAttachment[];
}
type XmlSelection = Cheerio<AnyNode>;
function xmlByName(scope: XmlSelection, name: string): XmlSelection {
  return scope.find("*").filter((_index, node) => node.type === "tag" && xmlLocalName(node.name) === name);
}
function xmlChild(scope: XmlSelection, name: string): XmlSelection {
  return scope.children().filter((_index, node) => node.type === "tag" && xmlLocalName(node.name) === name).first();
}
function xmlChildText(scope: XmlSelection, name: string): string | null {
  return xmlChild(scope, name).text().trim() || null;
}
function xmlEscape(value: string): string { return value.replace(/[<>&"']/g, (character) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;", '"': "&quot;", "'": "&apos;" })[character]!); }
function xmlLocalName(value: string): string { return value.split(":").pop()!; }
function requiredSetting(context: ConnectorContext | undefined, name: string): string | null {
  return string(context?.settings?.[name]);
}
function elicenseConfig(context: ConnectorContext | undefined): { config?: ELicenseConfig; missing: string[] } {
  const soapEndpoint = requiredSetting(context, "elicenseSoapEndpoint");
  const signerUrl = requiredSetting(context, "elicenseSignerUrl");
  const senderId = requiredSetting(context, "elicenseSenderId");
  const fileDataServiceId = requiredSetting(context, "elicenseFileDataServiceId");
  const fileDataSessionId = requiredSetting(context, "elicenseFileDataSessionId");
  const senderPassword = context?.credentials?.elicenseSenderPassword;
  const p12File = context?.credentials?.elicenseP12File;
  const p12Password = context?.credentials?.elicenseP12Password;
  const missing = [
    !soapEndpoint && "elicenseSoapEndpoint",
    !signerUrl && "elicenseSignerUrl",
    !senderId && "elicenseSenderId",
    !senderPassword && "ELICENSE_SENDER_PASSWORD",
    !p12File && "ELICENSE_P12_FILE",
    !p12Password && "ELICENSE_P12_PASSWORD",
    !fileDataServiceId && "elicenseFileDataServiceId",
    !fileDataSessionId && "elicenseFileDataSessionId",
  ].filter((name): name is string => Boolean(name));
  if (missing.length || !soapEndpoint || !signerUrl || !senderId || !senderPassword || !p12File || !p12Password || !fileDataServiceId || !fileDataSessionId) return { missing };
  return { config: { soapEndpoint, signerUrl, senderId, senderPassword, p12File, p12Password, fileDataServiceId, fileDataSessionId }, missing };
}
function validateSignerUrl(value: string): string {
  const url = new URL(value);
  const hostname = url.hostname.toLowerCase();
  const loopback = hostname === "localhost" || hostname === "127.0.0.1" || hostname === "[::1]";
  if ((url.protocol !== "http:" && url.protocol !== "https:") || url.username || url.password || url.search || url.hash || url.pathname !== "/" ||
    url.protocol === "http:" && !loopback) throw new Error("NCANode URL must be its configured v1 root, using loopback HTTP or HTTPS.");
  return url.toString();
}
function buildSyncEnvelope(input: { serviceId: string; senderId: string; senderPassword: string; requestData: string; sessionId?: string }): string {
  return `<soap:Envelope xmlns:soap="http://www.w3.org/2003/05/soap-envelope" xmlns:typ="${ELICENSE_SYNC_NS}" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xmlns:xs="http://www.w3.org/2001/XMLSchema"><soap:Header/><soap:Body><typ:SendMessage><request><requestInfo><messageId>${randomUUID()}</messageId><serviceId>${xmlEscape(input.serviceId)}</serviceId><messageDate>${new Date().toISOString()}</messageDate><sender><senderId>${xmlEscape(input.senderId)}</senderId><password>${xmlEscape(input.senderPassword)}</password></sender>${input.sessionId ? `<sessionId>${xmlEscape(input.sessionId)}</sessionId>` : ""}</requestInfo><requestData>${input.requestData}</requestData></request></typ:SendMessage></soap:Body></soap:Envelope>`;
}
function searchRequest(config: ELicenseConfig, bin: string, pageIndex: number): string {
  const data = `<data xsi:type="q1:UniversalLicenseRequestV2" xmlns:q1="${ELICENSE_SEARCH_NS}"><q1:IinBin>${bin}</q1:IinBin><q1:IssueDate xsi:nil="true"/><q1:PageIndex>${pageIndex}</q1:PageIndex><q1:PageSize>${ELICENSE_PAGE_SIZE}</q1:PageSize></data>`;
  return buildSyncEnvelope({ serviceId: "Gbdel_EgovLicenseSearchService", senderId: config.senderId, senderPassword: config.senderPassword, requestData: data });
}
function fileDataRequest(config: ELicenseConfig, signedXml: string): string {
  if (signedXml.includes("]]>")) throw new Error("NCANode signed XML cannot be safely represented in the FileData CDATA payload.");
  const data = `<data xmlns:xsd="http://www.w3.org/2001/XMLSchema" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xsi:type="xsd:string"><![CDATA[${signedXml}]]></data>`;
  return buildSyncEnvelope({ serviceId: config.fileDataServiceId, senderId: config.senderId, senderPassword: config.senderPassword, sessionId: config.fileDataSessionId, requestData: data });
}
async function readBoundedResponse(response: Response, maxBytes: number): Promise<Uint8Array> {
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) throw new Error("Remote response exceeds the configured byte limit.");
  if (!response.body) return new Uint8Array();
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  while (true) {
    const part = await reader.read();
    if (part.done) break;
    size += part.value.byteLength;
    if (size > maxBytes) { await reader.cancel(); throw new Error("Remote response exceeds the configured byte limit."); }
    chunks.push(part.value);
  }
  const body = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { body.set(chunk, offset); offset += chunk.byteLength; }
  return body;
}
async function signFileDataRequest(config: ELicenseConfig, xml: string, p12: Uint8Array, signal?: AbortSignal): Promise<string> {
  const body = JSON.stringify({ version: "1.0", method: "XML.sign", params: { p12: Buffer.from(p12).toString("base64"), password: config.p12Password, xml, createTsp: false } });
  let response: Response;
  try { response = await fetch(config.signerUrl, { method: "POST", headers: { "content-type": "application/json" }, body, redirect: "error", signal }); }
  catch { throw new Error("Configured NCANode signing request failed."); }
  if (!response.ok) throw new Error(`Configured NCANode returned HTTP ${response.status}.`);
  const responseBody = await readBoundedResponse(response, MAX_NCANODE_RESPONSE_BYTES);
  let parsed: unknown;
  try { parsed = JSON.parse(new TextDecoder().decode(responseBody)); } catch { throw new Error("Configured NCANode returned invalid JSON."); }
  const result = object(object(parsed).result);
  if (object(parsed).status !== 0 || typeof result.xml !== "string") throw new Error("Configured NCANode did not return a signed FileDataRequest XML document.");
  const signed = parseXmlDocument(result.xml).root;
  const fileRequest = xmlByName(signed, "FileDataRequest").first();
  if (!fileRequest.length || !xmlByName(fileRequest, "Signature").length) throw new Error("Configured NCANode did not return a signed FileDataRequest XML document.");
  return result.xml;
}
async function readP12(config: ELicenseConfig): Promise<Uint8Array> {
  try {
    const fileInfo = await stat(config.p12File);
    if (!fileInfo.isFile() || fileInfo.size < 1 || fileInfo.size > MAX_NCANODE_P12_BYTES) throw new Error();
    const content = await readFile(config.p12File);
    if (!content.length || content.length > MAX_NCANODE_P12_BYTES) throw new Error();
    return content;
  } catch { throw new Error("Configured E-License signing certificate file is missing, unreadable or exceeds 16 MiB."); }
}
async function elicenseSoapRequest(endpoint: string, xml: string, context?: ConnectorContext): Promise<HttpResult> {
  return (context?.http ?? defaultHttpClient).request(endpoint, {
    method: "POST", body: xml, headers: { accept: "application/soap+xml, text/xml", "content-type": "application/soap+xml; charset=utf-8" },
    allowedHosts: [new URL(endpoint).hostname], acceptedMediaTypes: ELICENSE_XML_TYPES,
    limits: { maxBytes: MAX_ELICENSE_SOAP_BYTES }, signal: context?.signal,
  });
}
function parseXmlDocument(xml: string): { $: CheerioAPI; root: XmlSelection } {
  const $ = load(xml, { xml: { xmlMode: true } });
  return { $, root: $.root() };
}
function responseStatus(xml: string): { statusCode: string | null; message: string | null } {
  const { root } = parseXmlDocument(xml);
  const status = xmlByName(root, "status").first();
  return { statusCode: xmlByName(status, "code").first().text().trim() || null, message: xmlByName(status, "message").first().text().trim() || null };
}
function readELicensePage(xml: string, requestedPage: number): { fields: ELicenseFields[]; totalCount: number; pageSize: number } {
  const { $, root } = parseXmlDocument(xml);
  const typedData = xmlByName(root, "data").first();
  const wrappedResponse = xmlByName(root, "UniversalLicenseResponseV2").first();
  const response = wrappedResponse.length ? wrappedResponse : typedData;
  if (!response.length || xmlChildText(response, "Success")?.toLowerCase() !== "true") throw new Error("E-License search response did not report a successful UniversalLicenseResponseV2 result.");
  const pageIndex = Number(xmlChildText(response, "PageIndex"));
  const pageSize = Number(xmlChildText(response, "PageSize"));
  const totalCount = Number(xmlChildText(response, "TotalCount"));
  if (pageIndex !== requestedPage || !Number.isSafeInteger(pageSize) || pageSize < 1 || pageSize > 200 || !Number.isSafeInteger(totalCount) || totalCount < 0) {
    throw new Error("E-License returned invalid page metadata.");
  }
  const rows = xmlByName(response, "ResultingDocument").toArray();
  if (rows.length > pageSize || totalCount < rows.length || requestedPage * pageSize >= totalCount && rows.length > 0) throw new Error("E-License returned inconsistent page counts.");
  const fields = rows.map((node): ELicenseFields => {
    const row = $(node);
    const status = xmlChild(row, "Status");
    const licensor = xmlChild(row, "Licensiar");
    const service = xmlChild(row, "Service");
    const text = (scope: XmlSelection, name: string) => xmlChildText(scope, name);
    const result: ELicenseFields = {
      iinBin: text(row, "IinBin"), series: text(row, "Series"), number: text(row, "Number"),
      globalUniqueNumber: text(row, "GlobalUniqueNumber"), nikadNumber: text(row, "NikadNumber"), reqNikadNumber: text(row, "ReqNikadNumber"),
      dateIssue: text(row, "DateIssue"), validityStartDate: text(row, "ValidityStartDate"), validityEndDate: text(row, "ValidityEndDate"),
      licensorBin: text(licensor, "Bin"), licensorNameRu: text(licensor, "NameRu"), licensorNameKz: text(licensor, "NameKz"),
      serviceCode: text(service, "Code"), serviceNameRu: text(service, "NameRu"),
      statusCode: text(status, "Code"), statusNameRu: text(status, "NameRu"), statusNameKz: text(status, "NameKz"),
      objectAddressRu: text(row, "ObjectAddressRu"), objectAddressKz: text(row, "ObjectAddressKz"), documentType: text(row, "DocumentType"),
      documentGuids: xmlByName(row, "DocumentGuid").toArray().map((guid) => $(guid).text().trim()).filter(Boolean),
      attachments: xmlByName(row, "AttachmentDocument").toArray().map((attachmentNode) => {
        const attachment = $(attachmentNode);
        const attachmentStatus = xmlChild(attachment, "Status");
        const attachmentLicensor = xmlChild(attachment, "Licensiar");
        return {
          number: text(attachment, "Number"), globalUniqueNumber: text(attachment, "GlobalUniqueNumber"),
          issueDate: text(attachment, "IssueDate"), validityStartDate: text(attachment, "ValidityStartDate"), validityEndDate: text(attachment, "ValidityEndDate"),
          productionBaseRu: text(attachment, "ProductionBaseRu"), productionBaseKz: text(attachment, "ProductionBaseKz"),
          licensorBin: text(attachmentLicensor, "Bin"), licensorNameRu: text(attachmentLicensor, "NameRu"),
          statusCode: text(attachmentStatus, "Code"), statusNameRu: text(attachmentStatus, "NameRu"),
          subTypes: xmlByName(attachment, "DictionaryRecord").toArray().map((dictionaryNode) => {
            const dictionary = $(dictionaryNode);
            return { code: text(dictionary, "Code"), nameRu: text(dictionary, "NameRu"), nameKz: text(dictionary, "NameKz"), nameEn: text(dictionary, "NameEn") };
          }),
        };
      }),
    };
    return result;
  });
  if (totalCount > 0 && rows.length === 0) throw new Error("E-License returned an empty page despite reporting matching records.");
  return { fields, totalCount, pageSize };
}
function fileDataXml(fileId: string, part: number): string {
  return `<?xml version="1.0" encoding="UTF-8"?><FileDataRequest xmlns="${ELICENSE_FILE_NS}"><FileId>${xmlEscape(fileId)}</FileId><FilePart>${part}</FilePart></FileDataRequest>`;
}
async function readFileDataPart(xml: string, expectedFileId: string, expectedPart: number): Promise<{ bytes: Uint8Array; fileLength: number; fileName: string | null; md5: string | null }> {
  const { root } = parseXmlDocument(xml);
  const data = xmlByName(root, "data").first().text().trim();
  const payload = data.startsWith("<") ? parseXmlDocument(data).root : root;
  const text = (name: string) => xmlByName(payload, name).first().text().trim() || null;
  const fileId = text("FileId");
  const partNumber = Number(text("PartNumber"));
  const fileLength = Number(text("FileLength"));
  const encoded = text("PartBytes")?.replace(/\s+/gu, "") ?? "";
  if (fileId !== expectedFileId || partNumber !== expectedPart || !Number.isSafeInteger(fileLength) || fileLength < 1 || fileLength > MAX_DOCUMENT_BYTES ||
    !encoded || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/u.test(encoded)) {
    throw new Error("E-License FileData returned invalid file identity, part numbering, length or base64 bytes.");
  }
  const bytes = Buffer.from(encoded, "base64");
  if (!bytes.length || bytes.toString("base64") !== encoded) throw new Error("E-License FileData returned invalid base64 bytes.");
  return { bytes, fileLength, fileName: text("FileName"), md5: text("Md5") };
}
function pageCursor(input: DiscoveryInput): ELicenseCursor {
  if (!input.cursor) return { binIndex: 0, pageIndex: 0 };
  try {
    const value: unknown = JSON.parse(input.cursor);
    const cursor = object(value);
    if (!Number.isSafeInteger(cursor.binIndex) || Number(cursor.binIndex) < 0 || !Number.isSafeInteger(cursor.pageIndex) || Number(cursor.pageIndex) < 0 ||
      cursor.totalCount !== undefined && (!Number.isSafeInteger(cursor.totalCount) || Number(cursor.totalCount) < 0)) throw new Error();
    return { binIndex: Number(cursor.binIndex), pageIndex: Number(cursor.pageIndex), ...(cursor.totalCount !== undefined ? { totalCount: Number(cursor.totalCount) } : {}) };
  } catch { throw new Error("Некорректный курсор поиска E-License."); }
}
function targetForELicenseBin(target: SourceTarget | undefined, bin: string): SourceTarget | undefined {
  if (!target || ![...(target.bins ?? []), ...(target.companies ?? []).flatMap((company) => company.bins)].includes(bin)) return undefined;
  const companies = (target.companies ?? []).filter((company) => company.bins.includes(bin));
  const companyId = target.bins?.includes(bin) ? target.companyId : undefined;
  return { bins: [bin], ...(companyId ? { companyId } : {}), ...(companies.length ? { companies } : {}) };
}
function elicenseBins(input: DiscoveryInput): string[] {
  const explicit = string(input.externalIds?.bin) ?? (/^\d{12}$/.test(input.query ?? "") ? input.query! : null);
  return [...new Set(explicit ? [explicit] : [...(input.target?.bins ?? []), ...(input.target?.companies ?? []).flatMap((company) => company.bins)])];
}
function elicenseTarget(bin: string | null, queryBin: string, target: SourceTarget | undefined): SourceTarget | undefined {
  return bin === queryBin ? targetForELicenseBin(target, bin) : undefined;
}
function elicenseRecordHasExactBin(record: SourceRecord): boolean {
  const details = object(record.data?.elicense);
  const queryBin = string(details.queryBin);
  const sourceBin = string(object(details.sourceReported).iinBin);
  return !!queryBin && /^\d{12}$/.test(queryBin) && sourceBin === queryBin;
}
function elicenseRecords(fields: ELicenseFields[], queryBin: string, pageIndex: number, totalCount: number, pageSize: number, target: SourceTarget | undefined): SourceRecord[] {
  return fields.filter((row) => row.iinBin === queryBin).flatMap((row, rowIndex) => {
    const documentGuids = [...new Set(row.documentGuids)];
    const identities: (string | null)[] = documentGuids.length ? documentGuids : [null];
    return identities.map((documentGuid) => {
      if (documentGuid && !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(documentGuid)) throw new Error("E-License returned an invalid DocumentGuid.");
      const externalId = documentGuid ? sha256(`${queryBin}:${documentGuid}`) : sha256(JSON.stringify({ queryBin, pageIndex, rowIndex, row }));
      const title = [row.documentType, row.series, row.number, row.globalUniqueNumber].filter(Boolean).join(" ") || `E-License: ${row.iinBin ?? "БИН не указан"}`;
      return {
        externalId, url: ELICENSE_SEARCH, title, kind: "document",
        data: { elicense: { queryBin, documentGuid, sourceReported: row, pageIndex, pageSize, totalCount }, target: elicenseTarget(row.iinBin, queryBin, target) },
      };
    });
  });
}
function soapStatus(xml: string): string | null {
  return responseStatus(xml).statusCode;
}
function elicenseConfigUrl(config: ELicenseConfig): { soapEndpoint: string; signerUrl: string } {
  const endpoint = validatePublicUrl(config.soapEndpoint);
  if (endpoint.search || endpoint.hash) throw new Error("E-License SOAP endpoint cannot contain query parameters or a fragment.");
  return { soapEndpoint: endpoint.toString(), signerUrl: validateSignerUrl(config.signerUrl) };
}
async function elicensePdf(record: SourceRecord, config: ELicenseConfig, context?: ConnectorContext): Promise<FetchedDocument> {
  const details = object(record.data?.elicense);
  const documentGuid = string(details.documentGuid);
  if (!documentGuid || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(documentGuid)) throw new Error("E-License source record has no valid DocumentGuid.");
  const { soapEndpoint, signerUrl } = elicenseConfigUrl(config);
  const p12 = await readP12(config);
  const parts: Uint8Array[] = [];
  let length: number | null = null;
  let expectedMd5: string | null = null;
  let fileName: string | null = null;
  let received = 0;
  for (let part = 1; length === null || received < length; part += 1) {
    const unsignedXml = fileDataXml(documentGuid, part);
    const signedXml = await signFileDataRequest({ ...config, signerUrl }, unsignedXml, p12, context?.signal);
    const result = await elicenseSoapRequest(soapEndpoint, fileDataRequest(config, signedXml), context);
    if (!result.document || result.access.status !== "available") throw new Error(`E-License FileData request failed: ${result.access.status}.`);
    const responseXml = decodeText(result.document.body);
    const statusCode = soapStatus(responseXml);
    if (statusCode !== "SCSS001") throw new Error(`E-License FileData returned response status ${statusCode ?? "missing"}.`);
    const responsePart = await readFileDataPart(responseXml, documentGuid, part);
    if (length === null) length = responsePart.fileLength;
    if (length !== responsePart.fileLength || received + responsePart.bytes.byteLength > length) throw new Error("E-License FileData returned inconsistent total file length.");
    if (!responsePart.md5 || !/^[0-9a-f]{32}$/i.test(responsePart.md5)) throw new Error("E-License FileData response has no valid MD5 checksum.");
    if (expectedMd5 && expectedMd5 !== responsePart.md5.toLowerCase()) throw new Error("E-License FileData checksum changed between parts.");
    expectedMd5 = responsePart.md5.toLowerCase();
    fileName ??= responsePart.fileName;
    parts.push(responsePart.bytes);
    received += responsePart.bytes.byteLength;
  }
  if (length === null || received !== length) throw new Error("E-License FileData response is incomplete.");
  const body = Buffer.concat(parts.map((part) => Buffer.from(part)), length);
  if (createHash("md5").update(body).digest("hex") !== expectedMd5) throw new Error("E-License FileData document checksum does not match its response.");
  if (!isPdfDocument({ body, contentType: "application/pdf" })) throw new Error("E-License FileData returned a document that is not a valid PDF.");
  const safeFileName = fileName && !/[\\/\u0000-\u001f]/u.test(fileName) ? fileName : undefined;
  const fetchedAt = new Date().toISOString();
  return { body, url: record.url, requestedUrl: record.url, contentType: "application/pdf", ...(safeFileName ? { filename: safeFileName } : {}),
    fetchedAt, status: 200, headers: { "content-type": "application/pdf", "content-length": String(body.byteLength) } };
}

/** RFC 4180, including embedded commas/newlines and doubled quotes. Malformed rows fail closed. */
function csvRows(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  let closed = false;
  const source = text.replace(/^\uFEFF/, "");
  for (let index = 0; index < source.length; index += 1) {
    const character = source[index]!;
    if (quoted) {
      if (character === '"') {
        if (source[index + 1] === '"') { field += '"'; index += 1; }
        else { quoted = false; closed = true; }
      } else field += character;
      continue;
    }
    if (character === '"') {
      if (field || closed) throw new Error("MIO CSV contains an unexpected quote");
      quoted = true;
    } else if (character === ",") { row.push(field); field = ""; closed = false; }
    else if (character === "\r" || character === "\n") {
      if (character === "\r" && source[index + 1] === "\n") index += 1;
      row.push(field);
      if (row.some((cell) => cell.trim())) rows.push(row);
      row = []; field = ""; closed = false;
      if (rows.length > 100_000) throw new Error("MIO CSV exceeds the 100,000-row bound");
    } else {
      if (closed) throw new Error("MIO CSV contains data after a closing quote");
      field += character;
    }
  }
  if (quoted) throw new Error("MIO CSV contains an unterminated quoted field");
  if (field || row.length || closed) { row.push(field); if (row.some((cell) => cell.trim())) rows.push(row); }
  return rows;
}

interface MioRow { fields: Record<string, string>; line: number }
function parseMio(document: FetchedDocument): MioRow[] {
  const [header, ...rows] = csvRows(decodeText(document.body));
  if (!header || header.length !== MIO_FIELDS.length || MIO_FIELDS.some((field, index) => header[index] !== field)) throw new Error("MIO CSV schema differs from the verified Kazreestr publication");
  const seen = new Set<string>();
  return rows.map((values, index) => {
    if (values.length !== header.length) throw new Error(`MIO CSV record ${index + 2} has ${values.length} columns, expected ${header.length}`);
    const fields = Object.fromEntries(header.map((field, index) => [field, normalizeText(values[index]!)]));
    if (!/^\d+$/.test(fields.id!) || !fields.object_name || seen.has(fields.id!)) throw new Error(`MIO CSV record ${index + 2} has no unique object identity`);
    seen.add(fields.id!);
    return { fields, line: index + 2 };
  });
}
function mioText(row: MioRow): string { return MIO_FIELDS.filter((field) => row.fields[field]).map((field) => `${field}: ${row.fields[field]}`).join("\n"); }

class MioAdapter implements SourceAdapter {
  readonly name: string;
  readonly capabilities = adapterCapabilities({ transports: ["http", "json"], discovery: true, access: "public", coverage: MIO_COVERAGE.description,
    rights: { status: "official_documents", note: "Официальная публикация Казреестра в Ashyq; атрибуция, дата среза и первичный URL сохраняются, исходный CSV остается приватным." }, limitations: MIO_COVERAGE.limitations });
  constructor(readonly id: "ashyq-mio" | "qazreestr") { this.name = id === "qazreestr" ? "Казреестр, официальная открытая проекция МИО" : "Ashyq Data, долевое строительство МИО"; }

  async discover(input: DiscoveryInput = {}, context?: ConnectorContext): Promise<DiscoveryResult> {
    const selectedId = string(input.externalIds?.mioObjectId);
    const number = string(input.externalIds?.permitNumber ?? input.externalIds?.warrantyNumber);
    const query = string(input.query);
    const target = sourceTargetFromRecord({ externalId: "query", url: MIO_METADATA_URL, data: { target: input.target } });
    const targetHasIdentifiers = Boolean(target?.projectName || target?.projectAliases?.length || target?.address || target?.bins?.length || target?.developerNames?.length || target?.companies?.length);
    if (!targetHasIdentifiers && !query && !input.region?.name && !selectedId && !number) return failedDiscovery(sourceAccess("needs_configuration", "Нужен target с идентификаторами, query, region.name, mioObjectId или permitNumber для ограниченной выборки среза.", { action: MIO_DATASET_PAGE }), MIO_COVERAGE);
    const client = context?.http ?? defaultHttpClient;
    const metadata = await client.request(MIO_METADATA_URL, { allowedHosts: ["ashyq.data.gov.kz"], acceptedMediaTypes: JSON_TYPES, signal: context?.signal });
    if (!metadata.document || metadata.access.status !== "available") return failedDiscovery(metadata.access, MIO_COVERAGE);
    try {
      const response = parseJsonDocument({ ...metadata, record: { externalId: MIO_DATASET_ID, url: MIO_METADATA_URL } });
      const distributions = object(object(response.aspects)["dataset-distributions"]).distributions;
      if (!Array.isArray(distributions)) throw new Error("MIO dataset metadata has no distribution list");
      const distribution = distributions.map((value) => object(object(object(value).aspects)["dcat-distribution-strings"])).find((distribution) =>
        typeof distribution.downloadURL === "string" && new URL(distribution.downloadURL).href === MIO_CSV_URL);
      if (!distribution) throw new Error("Verified MIO distribution is no longer listed by the official dataset metadata");
      const downloadUrl = validatePublicUrl(new URL(String(distribution.downloadURL)).toString(), ["magda-minio-web.data.gov.kz"]).toString();
      const result = await client.request(downloadUrl, { allowedHosts: ["magda-minio-web.data.gov.kz"], acceptedMediaTypes: ["text/csv", "application/csv", "application/octet-stream", "text/plain"], limits: { maxBytes: 8 * 1024 * 1024 }, signal: context?.signal });
      if (!result.document || result.access.status !== "available") {
        const tlsFailure = /certificate|cert\b|TLS/i.test(result.access.message);
        return failedDiscovery({
          ...result.access, status: tlsFailure ? "unavailable" : result.access.status,
          message: `Не загружена официальная CSV-дистрибуция МИО: ${result.access.message}`,
          action: tlsFailure ? `${MIO_METADATA_URL} — допускается только закреплённый сертификат точной CSV-дистрибуции; замена или истечение сертификата требуют проверки и обновления привязки.` : downloadUrl,
        }, MIO_COVERAGE);
      }
      const rows = parseMio(result.document).filter((row) => {
        if (selectedId && row.fields.id !== selectedId || number && folded(row.fields.number!) !== folded(number)) return false;
        const text = mioText(row);
        if (query && !folded(text).includes(folded(query))) return false;
        if (input.region?.name && (!targetHasIdentifiers || !target?.city) && !folded(text).includes(folded(input.region.name))) return false;
        return !targetHasIdentifiers || matchSourceTarget(text, target!, downloadUrl).status !== "unrelated";
      });
      const start = offset(input);
      const limit = boundedLimit(input);
      const selected = rows.slice(start, start + limit);
      const coverage = this.id === "qazreestr" ? sourceCoverage(MIO_COVERAGE.description, [...MIO_COVERAGE.limitations,
        "Транзакционный https://qazreestr.kz/login.rddu.html требует eGov SSO/ЭЦП; здесь собирается только его отдельно опубликованный открытый срез."]) : MIO_COVERAGE;
      return { access: rows.length ? result.access : sourceAccess("no_coverage", "В опубликованном срезе нет кандидатов по заданным идентификаторам; отсутствие разрешения этим не установлено."),
        records: selected.map((row) => ({ externalId: row.fields.id!, url: `${MIO_DATASET_PAGE}#object-${row.fields.id}`, title: row.fields.object_name, kind: "project",
          document: result.document, data: { mioRow: row, target, datasetId: MIO_DATASET_ID, metadataUrl: MIO_METADATA_URL, csvUrl: downloadUrl, datasetLicense: string(distribution.license) } })),
        ...(start + selected.length < rows.length ? { nextCursor: String(start + selected.length) } : {}), coverage };
    } catch (error) { return failedDiscovery(sourceAccess("error", error instanceof Error ? error.message : "MIO parsing failed"), MIO_COVERAGE); }
  }
  async fetch(record: SourceRecord, context?: ConnectorContext): Promise<FetchResult> {
    if (record.document && record.data?.mioRow) return { access: sourceAccess("available", "Запись выделена из опубликованного CSV.", { checkedAt: record.document.fetchedAt }), record, document: record.document, payload: record.data.mioRow };
    const result = await this.discover({ externalIds: { mioObjectId: record.externalId }, target: sourceTargetFromRecord(record), limit: 1 }, context);
    const found = result.records.find((candidate) => candidate.externalId === record.externalId);
    return found ? this.fetch(found, context) : { access: result.access.status === "available" ? sourceAccess("not_found", "Запись отсутствует в текущем срезе МИО.") : result.access, record };
  }
  async normalize(fetched: FetchResult): Promise<NormalizedSourceRecord> {
    if (fetched.access.status !== "available" || !fetched.document) throw new Error(`Cannot normalize MIO access state ${fetched.access.status}`);
    const payload = object(fetched.payload ?? fetched.record.data?.mioRow);
    const fields = object(payload.fields);
    if (string(fields.id) !== fetched.record.externalId || !string(fields.object_name)) throw new Error("MIO row identity differs from the requested object");
    const row: MioRow = { fields: Object.fromEntries(MIO_FIELDS.map((field) => [field, string(fields[field]) ?? ""])), line: Number(payload.line) };
    const text = mioText(row);
    const provenance = (field: string): Provenance => ({ sourceUrl: fetched.document!.url, locator: `csv:record:${row.line}:field:${field}`, quote: row.fields[field] ?? "" });
    const dates: SourceDate[] = [];
    const dateFields: Record<string, string> = { date_start: "source_reported_start", date_end: "planned_completion", time_modif: "source_modified_at", sdu_load_date: "dataset_loaded_at" };
    for (const [field, kind] of Object.entries(dateFields)) {
      const value = row.fields[field]!;
      const parsed = parseSourceDate(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(value) ? value.slice(0, 10) : value);
      if (parsed) dates.push({ ...parsed, kind, provenance: provenance(field) });
    }
    const participants: SourceParticipant[] = [{ role: "developer", name: row.fields.builder_name || null, bin: null, provenance: provenance("builder_name") },
      { role: "authorized_company", name: row.fields.auth_org_name || null, bin: null, provenance: provenance("auth_org_name") }].filter((participant) => participant.name);
    const target = sourceTargetFromRecord(fetched.record);
    return { sourceId: this.id, externalId: fetched.record.externalId, url: fetched.record.url, title: row.fields.object_name!, kind: "project", fetchedAt: fetched.document.fetchedAt,
      ...contentHashes(fetched.document.body, row.fields), parserVersion: "kazreestr-mio-csv-1", text,
      pages: [{ number: 1, text, fragments: MIO_FIELDS.filter((field) => row.fields[field]).map((field) => ({ text: `${field}: ${row.fields[field]}`, start: text.indexOf(`${field}:`), end: text.indexOf(`${field}:`) + field.length + 2 + row.fields[field]!.length, locator: provenance(field).locator })) }],
      extractionStatus: "ready", dates, participants, geometries: [], provenance: MIO_FIELDS.filter((field) => row.fields[field]).map(provenance),
      ...(target ? { identity: matchSourceTarget(text, target, fetched.document.url) } : {}),
      project: { name: row.fields.object_name!, address: row.fields.address_name || null, stage: "unknown", parts: [] },
      metadata: { sourceReported: row.fields, datasetId: MIO_DATASET_ID, metadataUrl: MIO_METADATA_URL, datasetLicense: fetched.record.data?.datasetLicense ?? null, attachments: [],
        publicFactsPermitted: true, publicFactsBasis: `${MIO_METADATA_URL} — официальная публикация институциональных полей Казреестра; фактическая проекция одной выбранной записи с атрибуцией (статьи 6(4), 8(4): https://adilet.zan.kz/rus/docs/Z960000006_). Лицензия дистрибуции сохраняется отдельно из актуальных метаданных.`,
        rawPublicDisplay: false, ...(this.id === "qazreestr" ? { publicProjectionOf: "https://qazreestr.kz/", transactionalAccess: "eGov SSO/ЭЦП" } : {}) }, warnings: [] };
  }
}

export const ashyqMioAdapter: SourceAdapter = new MioAdapter("ashyq-mio");
export const qazreestrAdapter: SourceAdapter = new MioAdapter("qazreestr");

export const equrylysAdapter: SourceAdapter = {
  id: "equrylys", name: "eQurylys, организации по БИН",
  capabilities: adapterCapabilities({ transports: ["json", "http"], discovery: true, access: "public", coverage: EQ_COVERAGE.description,
    rights: { status: "official_documents", note: "Публикуются только институциональные поля организации; личные данные сотрудников не запрашиваются." }, limitations: EQ_COVERAGE.limitations }),
  async discover(input: DiscoveryInput = {}, context?: ConnectorContext): Promise<DiscoveryResult> {
    const explicit = string(input.externalIds?.bin) ?? (/^\d{12}$/.test(input.query ?? "") ? input.query! : null);
    const bins = [...new Set(explicit ? [explicit] : [...(input.target?.bins ?? []), ...(input.target?.companies ?? []).flatMap((company) => company.bins)])];
    if (!bins.length || bins.length > 5 || bins.some((bin) => !/^\d{12}$/.test(bin))) return failedDiscovery(sourceAccess("needs_configuration", "Для eQurylys нужны от одного до пяти точных 12-значных БИН в target или externalIds.bin.", { action: "https://reestr.equrylys.kz/organizations" }), EQ_COVERAGE);
    const records: SourceRecord[] = [];
    const limitations: string[] = [];
    const failures: SourceAccess[] = [];
    for (const bin of bins) {
      try {
        const indexUrl = new URL(`${EQ_API}/organizations`);
        indexUrl.searchParams.set("page", "0");
        indexUrl.searchParams.set("searchStr", bin);
        const index = await (context?.http ?? defaultHttpClient).request(indexUrl.toString(), { allowedHosts: ["registry.m10s.equrylys.app"], acceptedMediaTypes: JSON_TYPES, signal: context?.signal });
        if (!index.document || index.access.status !== "available") {
          failures.push({ ...index.access, message: `БИН ${bin}: ${index.access.message}` });
          if (["needs_authentication", "forbidden", "rate_limited"].includes(index.access.status)) break;
          continue;
        }
        const listing = object(JSON.parse(decodeText(index.document.body)));
        if (!Array.isArray(listing.data) || listing.data.length > 100 || !Number.isSafeInteger(listing.total) || Number(listing.total) < listing.data.length) throw new Error("eQurylys returned an unrecognized organization search response");
        const match = listing.data.map(object).find(row => string(row.bin) === bin);
        if (!match) {
          if (Number(listing.total) > listing.data.length) throw new Error("eQurylys organization search is incomplete; the exact BIN was not established");
          limitations.push(`БИН ${bin}: в полученной выдаче реестра запись не найдена.`);
          continue;
        }
        const record: SourceRecord = { externalId: bin, url: `${EQ_API}/organizations/${bin}`, kind: "official_notice",
          data: { target: input.target, equrylysDiscovery: { indexUrl: indexUrl.toString(), fetchedAt: index.document.fetchedAt, bin } } };
        const result = await this.fetch(record, context);
        if (!result.document || result.access.status !== "available") {
          failures.push({ ...result.access, message: `БИН ${bin}: ${result.access.message}` });
          if (["needs_authentication", "forbidden", "rate_limited"].includes(result.access.status)) break;
          continue;
        }
        const row = parseJsonDocument(result);
        if (string(row.bin) !== bin || !string(row.name)) throw new Error("eQurylys organization response differs from the exact requested BIN");
        records.push({ ...record, title: string(row.name)!, document: result.document });
      } catch (error) { failures.push(sourceAccess("error", `БИН ${bin}: ${error instanceof Error ? error.message : "eQurylys parse failed"}`)); }
    }
    return { access: failures[0] ?? sourceAccess(records.length ? "available" : "no_coverage", records.length ? "Институциональные карточки получены по точным БИН." : "В реестре eQurylys не найдены запрошенные организации; наличие строительных лицензий этим не проверено."),
      records, coverage: sourceCoverage(EQ_COVERAGE.description, [...EQ_COVERAGE.limitations, ...limitations, ...failures.map(failure => failure.message)]) };
  },
  async fetch(record: SourceRecord, context?: ConnectorContext): Promise<FetchResult> {
    if (!/^\d{12}$/.test(record.externalId)) return { access: sourceAccess("error", "Некорректный БИН eQurylys."), record };
    if (record.document) return { access: sourceAccess("available", "Карточка организации получена при обнаружении.", { checkedAt: record.document.fetchedAt }), record, document: record.document };
    const result = await (context?.http ?? defaultHttpClient).request(`${EQ_API}/organizations/${record.externalId}`, { allowedHosts: ["registry.m10s.equrylys.app"], acceptedMediaTypes: JSON_TYPES, signal: context?.signal });
    return { ...result, record };
  },
  async normalize(fetched: FetchResult): Promise<NormalizedSourceRecord> {
    const row = parseJsonDocument(fetched);
    const bin = string(row.bin);
    const name = string(row.name);
    if (bin !== fetched.record.externalId || !name) throw new Error("eQurylys organization identity differs from the exact requested BIN");
    const fields = { bin, name, address: string(row.address) };
    const text = Object.entries(fields).filter(([_field, value]) => value !== null).map(([field, value]) => `${field}: ${value}`).join("\n");
    const provenance = Object.entries(fields).filter(([_field, value]) => value !== null).map(([field, value]): Provenance => ({ sourceUrl: fetched.document!.url, locator: `json:$.${field}`, quote: value! }));
    const target = sourceTargetFromRecord(fetched.record);
    return { sourceId: this.id, externalId: bin, url: fetched.record.url, title: name, kind: "official_notice", fetchedAt: fetched.document!.fetchedAt,
      ...contentHashes(fetched.document!.body, fields), parserVersion: "equrylys-organization-2", text,
      pages: [{ number: 1, text, fragments: [{ text, start: 0, end: text.length, locator: "json:$" }] }], extractionStatus: "ready", dates: [], geometries: [], provenance,
      participants: [{ name, bin, role: "registered_organization", provenance: provenance[0]! }],
      ...(target ? { identity: matchSourceTarget(text, target, fetched.document!.url) } : {}),
      metadata: { sourceReported: fields, nativeDiscovery: fetched.record.data?.equrylysDiscovery, publicFactsPermitted: true, publicFactsBasis: `${EQ_API}/organizations/${bin} — официальная публичная институциональная карточка eQurylys: только БИН, наименование и адрес организации; статьи 6(4), 8(4) https://adilet.zan.kz/rus/docs/Z960000006_`, rawPublicDisplay: false }, warnings: [] };
  },
};

export const elicenseAdapter: SourceAdapter = {
  id: "elicense", name: "E-License, официальные разрешительные документы",
  capabilities: adapterCapabilities({ transports: ["pdf", "http"], discovery: true, access: "public", coverage: ELICENSE_COVERAGE.description,
    rights: { status: "not_confirmed", note: "Доступность документа не устанавливает право публикации его полного текста или персональных данных." }, limitations: ELICENSE_COVERAGE.limitations }),
  async discover(input: DiscoveryInput = {}, context?: ConnectorContext): Promise<DiscoveryResult> {
    if (input.url && !/^https:\/\/(?:www\.)?elicense\.kz\/LicensingContent\/SimpleSearchLicense(?:[?#]|$)/i.test(input.url)) {
      try {
        const url = validatePublicUrl(input.url, ["elicense.kz", "www.elicense.kz"]);
        if (!/\.pdf$/i.test(url.pathname)) return failedDiscovery(sourceAccess("needs_configuration", "Для прямой загрузки E-License нужна опубликованная ссылка PDF документа, не страница поиска/регистрации.", { action: ELICENSE_SEARCH }), ELICENSE_COVERAGE);
        const record: SourceRecord = { externalId: sha256(url.toString()), url: url.toString(), kind: "document", data: { target: input.target } };
        const result = await this.fetch(record, context);
        return result.document && result.access.status === "available" ? { access: result.access, records: [{ ...record, document: result.document }], coverage: ELICENSE_COVERAGE } : failedDiscovery(result.access, ELICENSE_COVERAGE);
      } catch (error) { return failedDiscovery(sourceAccess("error", error instanceof Error ? error.message : "Invalid E-License document URL"), ELICENSE_COVERAGE); }
    }
    const { config, missing } = elicenseConfig(context);
    if (!config) return failedDiscovery(sourceAccess("needs_configuration", `Для машинного поиска E-License нужны настройки: ${missing.join(", ")}.`, { action: ELICENSE_PASSPORT_URL }), ELICENSE_COVERAGE);
    let endpoints: { soapEndpoint: string; signerUrl: string };
    try { endpoints = elicenseConfigUrl(config); }
    catch { return failedDiscovery(sourceAccess("needs_configuration", "Настройки E-License или NCANode URL недействительны; проверьте адреса интеграции.", { action: ELICENSE_PASSPORT_URL }), ELICENSE_COVERAGE); }
    const bins = elicenseBins(input);
    if (!bins.length || bins.some((bin) => !/^\d{12}$/.test(bin))) {
      return failedDiscovery(sourceAccess("needs_configuration", "Для машинного поиска E-License нужны точные 12-значные БИН компании или компаний.", { action: ELICENSE_PASSPORT_URL }), ELICENSE_COVERAGE);
    }
    const cursor = pageCursor(input);
    if (cursor.binIndex >= bins.length) return failedDiscovery(sourceAccess("error", "Курсор поиска E-License указывает за пределы списка БИН."), ELICENSE_COVERAGE);
    const queryBin = bins[cursor.binIndex]!;
    try {
      const result = await elicenseSoapRequest(endpoints.soapEndpoint, searchRequest(config, queryBin, cursor.pageIndex), context);
      if (!result.document || result.access.status !== "available") return failedDiscovery(result.access, ELICENSE_COVERAGE);
      const xml = decodeText(result.document.body);
      const statusCode = soapStatus(xml);
      if (statusCode !== "SCSS001") throw new Error(`E-License search returned response status ${statusCode ?? "missing"}.`);
      const page = readELicensePage(xml, cursor.pageIndex);
      if (cursor.totalCount !== undefined && cursor.totalCount !== page.totalCount) throw new Error("E-License result total changed while paging; restart this BIN search to avoid missing or repeated records.");
      const expectedRows = Math.max(0, Math.min(page.pageSize, page.totalCount - cursor.pageIndex * page.pageSize));
      if (page.fields.length !== expectedRows) throw new Error("E-License response page is incomplete relative to its reported total.");
      const matchingRows = page.fields.filter((row) => row.iinBin === queryBin);
      const skippedRows = page.fields.length - matchingRows.length;
      const records = elicenseRecords(matchingRows, queryBin, cursor.pageIndex, page.totalCount, page.pageSize, input.target);
      const hasNextPage = cursor.pageIndex + 1 < Math.ceil(page.totalCount / page.pageSize);
      const hasNextBin = cursor.binIndex + 1 < bins.length;
      const next = hasNextPage
        ? { binIndex: cursor.binIndex, pageIndex: cursor.pageIndex + 1, totalCount: page.totalCount }
        : hasNextBin ? { binIndex: cursor.binIndex + 1, pageIndex: 0 } : null;
      const message = `E-License: обработана страница ${cursor.pageIndex + 1} из ${Math.ceil(page.totalCount / page.pageSize)} по точному БИН; получено строк: ${page.fields.length}, с точным совпадением БИН: ${matchingRows.length}, документов: ${records.length}.${skippedRows ? ` Пропущено строк без точного совпадения БИН: ${skippedRows}.` : ""}`;
      const coverage = skippedRows
        ? sourceCoverage(ELICENSE_COVERAGE.description, [...ELICENSE_COVERAGE.limitations,
          `Страница ${cursor.pageIndex + 1} по БИН ${queryBin}: пропущено ${skippedRows} строк без точного совпадения ответа IinBin; PDF для них не создавались.`])
        : ELICENSE_COVERAGE;
      return { access: sourceAccess("available", message),
        records, ...(next ? { nextCursor: JSON.stringify(next) } : {}), coverage };
    } catch (error) {
      return failedDiscovery(sourceAccess("error", error instanceof Error ? error.message : "Не удалось обработать ответ интеграционного поиска E-License."), ELICENSE_COVERAGE);
    }
  },
  async fetch(record: SourceRecord, context?: ConnectorContext): Promise<FetchResult> {
    if (record.data?.elicense) {
      if (!elicenseRecordHasExactBin(record)) return { access: sourceAccess("error", "E-License PDF не загружен: ответ не содержит точный БИН, совпадающий с запросом."), record };
      const { config, missing } = elicenseConfig(context);
      if (!config) return { access: sourceAccess("needs_configuration", `Для загрузки документа E-License нужны настройки: ${missing.join(", ")}.`, { action: ELICENSE_PASSPORT_URL }), record };
      try {
        if (record.document) return { access: sourceAccess("available", "Документ E-License уже сохранен.", { checkedAt: record.document.fetchedAt }), record, document: record.document };
        const document = await elicensePdf(record, config, context);
        return { access: sourceAccess("available", "Подписанный запрос FileData вернул проверенный PDF.", { checkedAt: document.fetchedAt }), record, document };
      } catch (error) { return { access: sourceAccess("error", error instanceof Error ? error.message : "Не удалось загрузить PDF E-License через FileData."), record }; }
    }
    let url: URL;
    try { url = validatePublicUrl(record.url, ["elicense.kz", "www.elicense.kz"]); }
    catch (error) { return { access: sourceAccess("error", error instanceof Error ? error.message : "Invalid E-License URL"), record }; }
    if (!/\.pdf$/i.test(url.pathname)) return { access: sourceAccess("needs_user_action", "Страница поиска E-License не является разрешительным документом.", { action: ELICENSE_SEARCH }), record };
    if (record.document) return { access: sourceAccess("available", "Документ E-License получен при обнаружении.", { checkedAt: record.document.fetchedAt }), record, document: record.document };
    const result = await (context?.http ?? defaultHttpClient).request(url.toString(), { allowedHosts: ["elicense.kz", "www.elicense.kz"], acceptedMediaTypes: ["application/pdf", "application/octet-stream"], signal: context?.signal,
      ...(context?.credentials?.cookie ? { authentication: { origin: url.origin, headers: { cookie: context.credentials.cookie } } } : {}) });
    return { ...result, record };
  },
  async normalize(fetched: FetchResult, context?: ConnectorContext): Promise<NormalizedSourceRecord> {
    const normalized = await normalizeFetchedDocument(this.id, fetched, "document", context);
    const details = object(fetched.record.data?.elicense);
    const reported = object(details.sourceReported);
    const queryBin = string(details.queryBin);
    const rowBin = string(reported.iinBin);
    const provenance: Provenance[] = Object.entries(reported).flatMap(([field, value]) => {
      if (value === null || value === undefined || Array.isArray(value) || typeof value === "object") return [];
      return [{ sourceUrl: fetched.document!.url, locator: `search:ResultingDocument/${field}`, quote: String(value) }];
    });
    const dates: SourceDate[] = [];
    for (const [field, kind] of [["dateIssue", "issued_at"], ["validityStartDate", "valid_from"], ["validityEndDate", "valid_until"]] as const) {
      const raw = string(reported[field]);
      const parsed = raw ? parseSourceDate(/^\d{4}-\d{2}-\d{2}/.test(raw) ? raw.slice(0, 10) : raw) : null;
      const evidence = provenance.find((item) => item.locator === `search:ResultingDocument/${field}`);
      if (parsed && evidence) dates.push({ ...parsed, kind, provenance: evidence });
    }
    const exactBin = rowBin && /^\d{12}$/.test(rowBin) && rowBin === queryBin ? rowBin : null;
    const binEvidence = exactBin ? provenance.find((item) => item.locator === "search:ResultingDocument/iinBin") : undefined;
    if (exactBin && binEvidence) normalized.participants.push({ name: null, bin: exactBin, role: "licensee", provenance: binEvidence });
    const target = sourceTargetFromRecord(fetched.record);
    if (target && exactBin) normalized.identity = matchSourceTarget(`BIN ${exactBin}`, target, fetched.document!.url, "publication");
    normalized.dates.push(...dates);
    normalized.provenance.push(...provenance);
    normalized.metadata = { ...normalized.metadata, sourceReported: reported, searchPage: { pageIndex: details.pageIndex, pageSize: details.pageSize, totalCount: details.totalCount },
      publicFactsPermitted: false, rawPublicDisplay: false };
    normalized.parserVersion = "elicense-document-search-2";
    Object.assign(normalized, contentHashes(fetched.document!.body, { text: normalized.text, reported }, { text: normalized.text, reported }));
    return normalized;
  },
};

const EGOV_DATASET = "gbd_ul";
const EGOV_VERSION = "v1";
const EGOV_METADATA = `https://data.egov.kz/meta/${EGOV_DATASET}/${EGOV_VERSION}`;
const EGOV_KEYS = "https://data.egov.kz/profile/apikeylist";
const EGOV_FIELDS = ["bin", "nameru", "namekz", "datereg", "okedru", "okedkz", "statusru", "statuskz", "id"] as const;
type EgovFields = Record<(typeof EGOV_FIELDS)[number], string | null>;
interface EgovEntry { fields: EgovFields; rowVersion: string; sourceRowIndices: number[] }
const EGOV_COVERAGE = sourceCoverage("Конкретный набор data.egov.kz gbd_ul/v1: институциональные поля ГБД «Юридические лица» по точному БИН.", [
  "Регистрация юридического лица не подтверждает право привлечения средств дольщиков или строительную лицензию.",
  "ФИО руководителя и иные персональные поля исключены из нормализованной проекции; полный ответ остается приватным.",
]);

/** Query-only API credentials must never escape into persisted URLs, raw JSON or diagnostics. */
function redactEgovResult(result: HttpResult, key: string, publicUrl: string): HttpResult {
  const variants = [...new Set([key, encodeURIComponent(key), JSON.stringify(key).slice(1, -1)])];
  const redact = (value: string) => variants.reduce((text, secret) => text.replaceAll(secret, "[REDACTED]"), value);
  const access = { ...result.access, message: redact(result.access.message), ...(result.access.action ? { action: redact(result.access.action) } : {}) };
  if (!result.document) return { access };
  const raw = decodeText(result.document.body);
  const redacted = redact(raw);
  return { access, document: { ...result.document, url: publicUrl, requestedUrl: publicUrl,
    body: redacted === raw ? result.document.body : new TextEncoder().encode(redacted),
    headers: Object.fromEntries(Object.entries(result.document.headers).map(([name, value]) => [name, redact(value)])) } };
}

function egovEntries(document: FetchedDocument): { entries: Map<string, EgovEntry[]>; returnedRows: number } {
  const response: unknown = JSON.parse(decodeText(document.body));
  if (!Array.isArray(response) || response.length > 5 || response.some((row) => !row || typeof row !== "object" || Array.isArray(row))) throw new Error("gbd_ul/v1 must return a bounded JSON array, not an error or login page");
  const entries = new Map<string, EgovEntry[]>();
  for (const [index, row] of response.entries()) {
    const fields = Object.fromEntries(EGOV_FIELDS.map((field) => [field, string(object(row)[field])])) as EgovFields;
    if (!fields.bin || !/^\d{12}$/.test(fields.bin)) throw new Error("gbd_ul/v1 legal entity has no valid BIN");
    if (!fields.nameru && !fields.namekz) throw new Error("gbd_ul/v1 legal entity has no source name");
    const variants = entries.get(fields.bin) ?? [];
    // The publisher can repeat an ID with different institutional facts. Neither ID nor BIN selects a current row.
    const rowVersion = sha256(JSON.stringify(fields));
    const duplicate = variants.find((entry) => entry.rowVersion === rowVersion);
    if (duplicate) duplicate.sourceRowIndices.push(index);
    else variants.push({ fields, rowVersion, sourceRowIndices: [index] });
    entries.set(fields.bin, variants);
  }
  for (const variants of entries.values()) variants.sort((a, b) => a.rowVersion.localeCompare(b.rowVersion));
  return { entries, returnedRows: response.length };
}

function egovTitle(bin: string, entries: EgovEntry[]): string {
  const names = [...new Set(entries.map(({ fields }) => (fields.nameru || fields.namekz)!))];
  return names.length === 1 ? names[0]! : `ГБД ЮЛ: БИН ${bin}`;
}

export const dataEgovAdapter: SourceAdapter = {
  id: "data-egov", name: "data.egov.kz, юридические лица ГБД ЮЛ",
  capabilities: adapterCapabilities({ transports: ["json", "http"], discovery: true, access: "public", coverage: EGOV_COVERAGE.description,
    rights: { status: "official_documents", note: "Только институциональные поля конкретного набора gbd_ul/v1; API-ключ и персональные поля не публикуются." }, limitations: EGOV_COVERAGE.limitations }),
  async discover(input: DiscoveryInput = {}, context?: ConnectorContext): Promise<DiscoveryResult> {
    const key = context?.credentials?.apiKey?.trim();
    if (!key) return failedDiscovery(sourceAccess("needs_authentication", "Для data.egov.kz gbd_ul/v1 нужен личный API-ключ разработчика (DATA_EGOV_API_KEY), передаваемый официальным API в параметре apiKey.", { action: `${EGOV_KEYS} — вход eGov SSO: https://data.egov.kz/security/login` }), EGOV_COVERAGE);
    const explicit = string(input.externalIds?.bin) ?? (/^\d{12}$/.test(input.query ?? "") ? input.query! : null);
    const bins = [...new Set(explicit ? [explicit] : [...(input.target?.bins ?? []), ...(input.target?.companies ?? []).flatMap((company) => company.bins)])];
    const name = !bins.length ? string(input.query) : null;
    const nameSearch = name ? legalNameKey(name) : null;
    if (bins.length > 5 || bins.some((bin) => !/^\d{12}$/.test(bin)) || !bins.length && (!name || name.length < 3 || name.length > 120 || !nameSearch)) return failedDiscovery(sourceAccess("needs_configuration", "Для gbd_ul/v1 нужны от одного до пяти точных БИН или название компании от 3 до 120 символов.", { action: EGOV_METADATA }), EGOV_COVERAGE);
    const records: SourceRecord[] = [];
    const failures: SourceAccess[] = [];
    const conflicts: string[] = [];
    const client = context?.http ?? defaultHttpClient;
    for (const bin of bins.length ? bins : [null]) {
      const publicUrl = new URL(`https://data.egov.kz/api/v4/${EGOV_DATASET}/${EGOV_VERSION}`);
      const query = bin ? { match: { bin } } : { bool: { should: [{ match_phrase: { nameru: nameSearch } }, { match_phrase: { namekz: nameSearch } }], minimum_should_match: 1 } };
      publicUrl.searchParams.set("source", JSON.stringify({ size: 5, query }));
      const requestUrl = new URL(publicUrl);
      requestUrl.searchParams.set("apiKey", key);
      const result = redactEgovResult(await client.request(requestUrl.toString(), { allowedHosts: ["data.egov.kz"], acceptedMediaTypes: JSON_TYPES, signal: context?.signal }), key, publicUrl.toString());
      if (!result.document || result.access.status !== "available") {
        failures.push({ ...result.access, message: `${bin ? `БИН ${bin}` : "Название компании"}: ${result.access.message}`,
          ...(result.access.httpStatus === 401 || result.access.httpStatus === 403 ? { action: EGOV_KEYS } : {}) });
        if (["needs_authentication", "forbidden", "rate_limited"].includes(result.access.status)) break;
        continue;
      }
      try {
        const { entries, returnedRows } = egovEntries(result.document);
        if (bin && [...entries.keys()].some((returnedBin) => returnedBin !== bin)) throw new Error("gbd_ul/v1 returned a row without the requested exact BIN");
        for (const [returnedBin, variants] of entries) {
          if (variants.length > 1) conflicts.push(`БИН ${returnedBin}: источник содержит ${variants.length} различающихся регистрационных строк; актуальная строка не определена.`);
          records.push({ externalId: returnedBin, url: publicUrl.toString(), title: egovTitle(returnedBin, variants), kind: "official_notice", document: result.document,
            data: { target: input.target, metadataUrl: EGOV_METADATA, ...(name ? { nameLookup: { query: name, returnedRows } } : {}) } });
        }
      } catch (error) { failures.push(sourceAccess("error", `${bin ? `БИН ${bin}` : "Название компании"}: ${error instanceof Error ? error.message : "gbd_ul/v1 parsing failed"}`)); }
    }
    return { access: failures[0] ?? sourceAccess(records.length ? "available" : "no_coverage", records.length ? `ГБД ЮЛ: получены регистрационные записи компаний.${conflicts.length ? ` ${conflicts.join(" ")}` : ""}` : "В текущем ответе gbd_ul/v1 подходящие записи не найдены."),
      records, coverage: sourceCoverage(EGOV_COVERAGE.description, [...EGOV_COVERAGE.limitations, ...conflicts, ...failures.map(failure => failure.message)]) };
  },
  async fetch(record: SourceRecord, context?: ConnectorContext): Promise<FetchResult> {
    if (!/^\d{12}$/.test(record.externalId)) return { access: sourceAccess("error", "Некорректный БИН ГБД ЮЛ."), record };
    if (record.document) {
      try {
        if (!egovEntries(record.document).entries.has(record.externalId)) throw new Error("ГБД ЮЛ: ответ не содержит точный БИН записи");
        return { access: sourceAccess("available", "Записи ГБД ЮЛ получены при обнаружении.", { checkedAt: record.document.fetchedAt }), record, document: record.document };
      } catch (error) { return { access: sourceAccess("error", error instanceof Error ? error.message : "Не удалось разобрать ГБД ЮЛ."), record }; }
    }
    const result = await this.discover({ externalIds: { bin: record.externalId }, target: sourceTargetFromRecord(record) }, context);
    const found = result.records.find((candidate) => candidate.externalId === record.externalId);
    return found ? this.fetch(found, context) : { access: result.access.status === "available" ? sourceAccess("not_found", "БИН не найден в ГБД ЮЛ.") : result.access, record };
  },
  async normalize(fetched: FetchResult): Promise<NormalizedSourceRecord> {
    if (!fetched.document || fetched.access.status !== "available") throw new Error(`Cannot normalize data.egov access state ${fetched.access.status}`);
    const response = egovEntries(fetched.document);
    const entries = response.entries.get(fetched.record.externalId);
    if (!entries?.length) throw new Error("ГБД ЮЛ: БИН записи не совпадает с точным запрошенным БИН");
    const conflictingFields = EGOV_FIELDS.filter((field) => new Set(entries.map(({ fields }) => fields[field])).size > 1);
    const sourceReported = Object.fromEntries(EGOV_FIELDS.filter((field) => !conflictingFields.includes(field)).map((field) => [field, entries[0]!.fields[field]]));
    const title = egovTitle(fetched.record.externalId, entries);
    const provenance: Provenance[] = [];
    const dates: SourceDate[] = [];
    const participants: SourceParticipant[] = [];
    const fragments: { text: string; start: number; end: number; locator: string }[] = [];
    const blocks: string[] = [];
    let start = 0;
    for (const entry of entries) {
      const fields = Object.entries(entry.fields).filter(([_field, value]) => value !== null);
      const text = `${entries.length > 1 ? `Запись ГБД ЮЛ ${entry.rowVersion}:\n` : ""}${fields.map(([field, value]) => `${field}: ${value}`).join("\n")}`;
      blocks.push(text);
      fragments.push({ text, start, end: start + text.length, locator: `json:$[${entry.sourceRowIndices[0]}]` });
      start += text.length + 2;
      for (const index of entry.sourceRowIndices) {
        provenance.push(...fields.map(([field, value]): Provenance => ({ sourceUrl: fetched.document!.url, locator: `json:$[${index}].${field}`, quote: value! })));
      }
      const locator = `json:$[${entry.sourceRowIndices[0]}]`;
      const registration = entry.fields.datereg;
      // XML Schema dates carry a calendar day and optional timezone, not a fabricated midnight instant.
      const zonedDate = registration?.match(/^(\d{4}-\d{2}-\d{2})(Z|[+-](?:(?:0\d|1[0-3]):[0-5]\d|14:00))$/);
      const parsed = registration ? parseSourceDate(zonedDate?.[1] ?? registration) : null;
      if (parsed) dates.push({ ...parsed, timeZone: zonedDate ? zonedDate[2] === "Z" ? "UTC" : zonedDate[2]! : parsed.timeZone, kind: "company_registered_at",
        provenance: provenance.find((item) => item.locator === `${locator}.datereg`)! });
      const name = (entry.fields.nameru || entry.fields.namekz)!;
      if (!participants.some((participant) => participant.name === name)) participants.push({ name, bin: entry.fields.bin, role: "legal_entity",
        provenance: provenance.find((item) => item.locator === `${locator}.bin`)! });
    }
    const text = blocks.join("\n\n");
    const target = sourceTargetFromRecord(fetched.record);
    const nameLookup = object(fetched.record.data?.nameLookup);
    const nameQuery = typeof nameLookup.query === "string" ? nameLookup.query : null;
    // A name lookup's completeness/uniqueness belongs to its entire preserved response,
    // not merely to one BIN's fields. Exact-BIN captures keep their existing semantics.
    const registration = entries.map(({ fields }) => fields);
    const normalizedContent = nameQuery ? { registration, nameLookup: { queryKey: legalNameKey(nameQuery), returnedRows: response.returnedRows },
      responseRows: [...response.entries].sort(([left], [right]) => left.localeCompare(right)) } : registration;
    return { sourceId: this.id, externalId: fetched.record.externalId, url: fetched.record.url, title, kind: "official_notice", fetchedAt: fetched.document.fetchedAt,
      ...contentHashes(fetched.document.body, normalizedContent), parserVersion: "data-egov-gbd-ul-3", text,
      pages: [{ number: 1, text, fragments }], extractionStatus: "ready", dates, participants, geometries: [], provenance,
      ...(target ? { identity: matchSourceTarget(text, target, fetched.document.url) } : {}),
      metadata: { datasetId: EGOV_DATASET, datasetVersion: EGOV_VERSION, metadataUrl: EGOV_METADATA, sourceReported,
        sourceReportedRows: entries, conflictingFields, currentStatusInference: "none", attachments: [],
        ...(nameQuery ? { nameLookup: { query: nameQuery, returnedRows: response.returnedRows } } : {}),
        publicFactsPermitted: true, publicFactsBasis: `${EGOV_METADATA} — официальный набор ГБД ЮЛ; публикуется только фактическая проекция БИН, наименования, даты регистрации, ОКЭД и статуса, без ФИО руководителя и адреса. Статьи 6(4), 8(4): https://adilet.zan.kz/rus/docs/Z960000006_`, rawPublicDisplay: false },
      warnings: conflictingFields.length ? ["conflicting_source_rows"] : [] };
  },
};

export const permitAdapters: SourceAdapter[] = [ashyqMioAdapter, elicenseAdapter, equrylysAdapter, qazreestrAdapter, dataEgovAdapter];
