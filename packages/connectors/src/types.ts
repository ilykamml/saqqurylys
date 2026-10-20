import type { PageReviewInput, PageReviewResult } from './page-review.js';
import type { HomeportalLookup } from './homeportal-registry.js';

export type AccessStatus =
  | "available" | "no_coverage" | "needs_configuration" | "needs_authentication"
  | "needs_user_action" | "permission_required" | "forbidden" | "rate_limited"
  | "unavailable" | "not_found" | "unsupported" | "error";

export interface SourceAccess {
  status: AccessStatus;
  message: string;
  checkedAt: string;
  httpStatus?: number;
  retryAfterSeconds?: number;
  action?: string;
}

export type MaterialKind = "project" | "document" | "official_notice" | "advertisement" | "news" | "telegram_post" | "court_act" | "geometry";
export type GeometryKind = "project_point" | "land_parcel" | "building_footprint" | "cadastral_quarter" | "planning_element" | "inferred_construction_zone";
export interface GeoJsonGeometry { type: string; coordinates?: unknown; geometries?: GeoJsonGeometry[] }
export interface Provenance {
  sourceUrl: string;
  locator: string;
  quote?: string;
  page?: number;
  bounds?: [number, number, number, number];
}
export interface SourceDate {
  kind: string;
  value: string;
  precision: "instant" | "day" | "month" | "year" | "quarter";
  timeZone: string | null;
  provenance: Provenance;
}
export interface SourceParticipant {
  name: string | null;
  bin: string | null;
  role: string;
  provenance: Provenance;
}
export interface SourceGeometry {
  kind: GeometryKind;
  geometry: GeoJsonGeometry;
  crs: "EPSG:4326";
  originalCrs: string;
  originalGeometry?: GeoJsonGeometry;
  relation?: "confirmed" | "candidate";
  accuracy: "source_reported" | "official" | "inferred";
  validation: "valid" | "invalid";
  warnings: string[];
  provenance: Provenance;
}
export interface TextFragment {
  text: string;
  start: number;
  end: number;
  bounds?: [number, number, number, number];
  locator?: string;
}
export interface ExtractedPage {
  number: number;
  text: string;
  width?: number;
  height?: number;
  fragments: TextFragment[];
}
export interface DocumentExtraction {
  status: "ready" | "partial" | "needs_ocr" | "unsupported";
  text: string;
  pages: ExtractedPage[];
  needsOcrPages: number[];
  language: "ru" | "kk" | "mixed" | "unknown";
  parserVersion: string;
  warnings: string[];
}
export interface ExtractionLimits {
  maxPages?: number;
  maxTextCharacters?: number;
  maxBytes?: number;
  timeoutMs?: number;
}
/** Only verified PDF bytes may use this allowance beyond ordinary byte limits. */
export interface DocumentByteAllowance {
  documentMaxBytes?: number;
}
export interface ExtractDocumentInput extends DocumentByteAllowance {
  bytes: Uint8Array;
  mediaType: string;
  filename?: string;
  sourceUrl?: string;
  limits?: ExtractionLimits;
  signal?: AbortSignal;
}
export interface HttpLimits {
  maxBytes?: number;
  maxRedirects?: number;
  timeoutMs?: number;
  minIntervalMs?: number;
  maxUrlLength?: number;
}
export interface HttpRequestOptions extends DocumentByteAllowance {
  method?: "GET" | "POST";
  json?: unknown;
  body?: string | Uint8Array;
  headers?: Record<string, string>;
  authentication?: { origin: string; headers: Record<string, string> };
  /** Fresh browser-owned cookies only: return bounded error documents and separately admitted redirect steps. */
  browser?: { origin: string; cookie?: string };
  allowedHosts?: string[];
  acceptedMediaTypes?: string[];
  limits?: HttpLimits;
  signal?: AbortSignal;
}
export interface FetchedDocument {
  body: Uint8Array;
  url: string;
  requestedUrl: string;
  contentType: string;
  filename?: string;
  fetchedAt: string;
  status: number;
  headers: Record<string, string>;
  /** Original separate Set-Cookie fields for an opted-in browser response; never comma-split cookies. */
  setCookieHeaders?: string[];
}
export interface HttpResult {
  access: SourceAccess;
  document?: FetchedDocument;
  /** Browser-only, validated next hop. The caller must admit a new request; never fulfill an automatic redirect. */
  redirect?: { url: string; setCookieHeaders?: string[] };
}
export interface HttpClient {
  request(url: string, options?: HttpRequestOptions): Promise<HttpResult>;
}
export interface SourceRecord {
  externalId: string;
  url: string;
  title?: string;
  kind?: MaterialKind;
  data?: Record<string, unknown>;
  document?: FetchedDocument;
}
export interface SourceTarget {
  point?: [number, number];
  cadastralNumbers?: string[];
  sourceUrls?: string[];
  companies?: { id: string; names: string[]; bins: string[] }[];
  projectId?: string;
  companyId?: string;
  projectName?: string;
  projectAliases?: string[];
  city?: string;
  address?: string;
  developerNames?: string[];
  bins?: string[];
  projectScope?: "whole_complex" | "explicit_part";
}
export interface SourceIdentityMatch {
  status: "matched" | "ambiguous" | "unrelated";
  subject: { type: "project" | "company"; id: string } | null;
  method: "programmatic" | "model";
  evidence: Provenance[];
  reasons: string[];
}
export interface DiscoveryInput {
  region?: { id?: string; name?: string; externalIds?: Record<string, string | number> };
  target?: SourceTarget;
  externalIds?: Record<string, string | number>;
  cursor?: string;
  limit?: number;
  url?: string;
  query?: string;
  domain?: string;
  advertiserId?: string;
  typeName?: string;
  bbox?: [number, number, number, number];
}
export interface SourceCoverage {
  complete: false;
  description: string;
  earliestDate?: string;
  limitations: string[];
}
export interface DiscoveryResult {
  access: SourceAccess;
  /** Individually acquired records remain usable when another requested target fails; access keeps that failure. */
  records: SourceRecord[];
  nextCursor?: string;
  coverage: SourceCoverage;
  /** Target-local native registry check; records remain actual source objects only. */
  homeportalLookup?: HomeportalLookup;
}
export interface FetchResult {
  access: SourceAccess;
  record: SourceRecord;
  document?: FetchedDocument;
  payload?: unknown;
}
export interface NormalizedProject {
  name: string;
  address: string | null;
  stage: "announced" | "design" | "construction" | "suspended" | "commissioned" | "cancelled" | "unknown";
  externalRegionId?: string;
  externalCityId?: string;
  parts: { name: string; externalId?: string }[];
}
export interface SourceImageCandidate {
  url: string;
  placement: "project_gallery" | "article" | "advertisement" | "unknown";
  provenance: Provenance;
  caption?: string;
  alt?: string;
  author?: string;
  width?: number;
  height?: number;
}
export interface NormalizedSourceRecord {
  sourceId: string;
  externalId: string;
  url: string;
  title: string;
  kind: MaterialKind;
  fetchedAt: string;
  rawHash: string;
  normalizedHash: string;
  significantHash: string;
  parserVersion: string;
  text: string;
  pages: ExtractedPage[];
  extractionStatus: DocumentExtraction["status"];
  dates: SourceDate[];
  participants: SourceParticipant[];
  geometries: SourceGeometry[];
  provenance: Provenance[];
  project?: NormalizedProject;
  identity?: SourceIdentityMatch;
  /** Independently evidenced local subjects from the same immutable semantic capture. */
  identityChecks?: Record<string, SourceIdentityMatch>;
  imageCandidates?: SourceImageCandidate[];
  metadata: Record<string, unknown>;
  warnings: string[];
}
/** Observed public DOM item, not a confirmed project link or advertising verdict. */
export interface BrowserFacebookPost {
  id: string;
  kind: "post" | "photo" | "video";
  url: string;
  text: string;
  date: { raw: string; locator: string } | null;
  media: { url: string; kind: "unverified_image" | "video" }[];
  outboundUrls: string[];
  provenance: Provenance;
}
export interface BrowserCaptureInput {
  url: string;
  purpose: "advertisement" | "official_document" | "facebook_wall";
  maxBytes: number;
  timeoutMs: number;
  /** Public Google advertiser-name search; candidates never confirm account ownership. */
  advertiserQuery?: string;
  /** Anonymous bounded DOM observation only; never a complete profile history. */
  facebookWall?: { maxPosts: number; maxScrolls: number };
  signal?: AbortSignal;
}
export interface BrowserCaptureResult {
  finalUrl: string;
  html: string;
  capturedAt: string;
  verifiedFilters: Record<string, string>;
  records?: BrowserAdvertisement[];
  advertiserSearch?: { query: string; candidateCount: number; selectedAdvertiserId?: string };
  /** True only when the source explicitly shows an empty result state, not merely when no cards were parsed. */
  emptyResultsVerified?: boolean;
  facebookWall?: {
    posts: BrowserFacebookPost[];
    scrolls: number;
    unidentifiedCards: number;
    complete: false;
    stopReason: "max_posts" | "max_scrolls" | "no_progress" | "login" | "challenge" | "consent" | "network_policy";
  };
  access: SourceAccess;
}
/** Implementations must apply the same DNS, navigation and subresource policy as SafeHttpClient. */
export interface BrowserBridge {
  securityPolicy: "public-network-only";
  capture(input: BrowserCaptureInput): Promise<BrowserCaptureResult>;
  /** Anonymous Google root/RPC HTTP. The callback makes every request; the scoped transport closes when it settles. */
  withGoogleAdsHttp?<T>(input: { signal?: AbortSignal }, use: (http: HttpClient) => Promise<T>): Promise<T>;
}
export interface BrowserAdvertisement {
  id: string;
  url: string;
  text: string;
  /** Actual creative copy only, excluding library controls and advertiser/account metadata. Missing never means the card text is creative copy. */
  creativeText?: string;
  advertiserId: string;
  advertiserName?: string;
  destinationUrls: string[];
  firstShownAt?: string;
  lastShownAt?: string;
  provenance: Provenance;
}
/** URL discovery only: no generated prose or publisher facts cross this boundary. */
export interface SearchUrlCandidatesResult {
  access: SourceAccess;
  completedSearch: boolean;
  candidates: { url: string; locator: string; evidence: "url_citation" | "tool_source" }[];
}
export interface ConnectorContext {
  http?: HttpClient;
  signal?: AbortSignal;
  /** True when the collector has exhausted this pass's request budget. */
  requestBudgetExhausted?: () => boolean;
  /** Reserves a request for a search provider that bypasses the ordinary transport. */
  consumeSearchRequest?: () => boolean;
  /** Operator-controlled trusted search service, never taken from a target or publisher URL. */
  searxngUrl?: string;
  /** SearXNG engine names used only for a reserve query after direct search fails or is empty. */
  searxngWarpEngines?: string[];
  permissions?: {
    automatedCollection?: boolean;
    aiUse?: boolean;
    publicDisplay?: boolean;
  };
  browser?: BrowserBridge;
  /** Optional paid fallback, called once only after direct search finds no candidates. */
  searchUrlCandidates?: (input: { query: string; signal?: AbortSignal }) => Promise<SearchUrlCandidatesResult>;
  /** Extracts the complete captured material without target IDs, browsing or invented URLs. */
  extractMaterial?: (input: PageReviewInput) => Promise<PageReviewResult>;
  /** Content-addressed private discovery state; cursors carry only its opaque storage key. */
  saveDiscoveryContinuation?: (value: unknown) => Promise<string>;
  loadDiscoveryContinuation?: (key: string) => Promise<unknown>;
  confirmedAdvertiserIds?: string[];
  confirmedDomains?: string[];
  settings?: Readonly<Record<string, unknown>>;
  credentials?: { apiKey?: string; bearerToken?: string; cookie?: string; elicenseSenderPassword?: string; elicenseP12File?: string; elicenseP12Password?: string };
}
export interface AdapterCapabilities {
  transports: ("http" | "json" | "pdf" | "html" | "wfs" | "browser" | "import")[];
  discovery: boolean;
  coverage: string;
  access: "public" | "configured_browser" | "manual_import";
  rights: { status: "not_confirmed" | "permission_required" | "official_documents"; note: string };
  limits: Required<HttpLimits>;
  limitations: string[];
}
export interface SourceAdapter {
  id: string;
  name: string;
  capabilities: AdapterCapabilities;
  discover(input?: DiscoveryInput, context?: ConnectorContext): Promise<DiscoveryResult>;
  fetch(record: SourceRecord, context?: ConnectorContext): Promise<FetchResult>;
  normalize(fetched: FetchResult, context?: ConnectorContext): Promise<NormalizedSourceRecord>;
}
