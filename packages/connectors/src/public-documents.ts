import { z } from "zod";
import { isPdfDocument } from "./documents.js";
import { canonicalUrl } from "./hash.js";
import { validatePublicUrl } from "./http.js";
import type { ConnectorContext, FetchedDocument, NormalizedSourceRecord, Provenance } from "./types.js";

const grantSchema = z.object({ kind: z.enum(["official", "project_brochure"]), anonymous: z.literal(true),
  provenance: z.object({ sourceUrl: z.string(), locator: z.string().min(1), quote: z.string().optional() }) });
export type PublicDocumentPermission = z.infer<typeof grantSchema>;
const BROCHURE = /буклет|brochure|презентац|presentation|каталог|catalog(?:ue)?/iu;
const PRIVATE_DOCUMENT = /(?:ИИН|ЖСН|IIN)\s*[:№]?\s*\d{12}|удостоверени[ея]\s+личности|копи[яию]\s+паспорт|персональн[\p{L}\s]{0,30}данн|конфиденциальн|не\s+для\s+публикации|confidential|personal\s+(?:data|identification)/iu;

function anonymousUrl(value: string): URL | undefined {
  try {
    const url = validatePublicUrl(value);
    if (url.protocol !== "https:" || /\/(?:login|private|personal|account|cabinet)(?:\/|$)/iu.test(url.pathname) ||
      [...url.searchParams.keys()].some(key => /token|secret|password|cookie|session|auth|api.?key|credential|signature|expires|^sig$|^key$/iu.test(key))) return undefined;
    return url;
  } catch { return undefined; }
}
function officialHost(host: string): boolean {
  return /(?:^|\.)gov\.kz$/iu.test(host) || /^(?:www\.)?(?:khc|homeportal)\.kz$/iu.test(host);
}

/** This grants only an acquired PDF, not its parent HTML, photographs or project identity. */
export function capturePublicDocumentPermission(normalized: NormalizedSourceRecord, document: FetchedDocument, context?: ConnectorContext,
  incoming?: Provenance): PublicDocumentPermission | undefined {
  if (normalized.kind !== "document" || normalized.sourceId === "document-import" || document.status < 200 || document.status >= 300 ||
    !isPdfDocument(document) || normalized.metadata.transport === "manual_import" || normalized.metadata.private === true ||
    context?.credentials?.apiKey || context?.credentials?.bearerToken || context?.credentials?.cookie ||
    PRIVATE_DOCUMENT.test(`${normalized.title}\n${normalized.text}`)) return undefined;
  const final = anonymousUrl(document.url);
  const requested = anonymousUrl(document.requestedUrl);
  if (!final || !requested) return undefined;
  if (normalized.extractionStatus === "ready" && officialHost(final.hostname) && officialHost(requested.hostname)) return { kind: "official", anonymous: true,
    provenance: { sourceUrl: document.url, locator: "http:anonymous-pdf" } };
  const origin = incoming ? anonymousUrl(incoming.sourceUrl) : undefined;
  const confirmed = context?.confirmedDomains ?? [];
  if (!origin || !confirmed.includes(origin.hostname) || !BROCHURE.test(`${incoming?.quote ?? ""}\n${normalized.title}`)) return undefined;
  return { kind: "project_brochure", anonymous: true, provenance: incoming! };
}

/** Recheck persisted provenance against this capture and the current confirmed domains, never a page-wide text permission. */
export function publicDocumentPermission(metadata: Record<string, unknown>, rawHash: string, contentType: string,
  sourceUrl: string, confirmedDomains?: readonly string[]): PublicDocumentPermission | undefined {
  const grant = grantSchema.safeParse(metadata.publicDocument);
  if (!grant.success || contentType.split(";")[0] !== "application/pdf" || !/^[a-f0-9]{64}$/u.test(rawHash) ||
    metadata.transport === "manual_import" || metadata.private === true) return undefined;
  const final = typeof metadata.finalUrl === "string" ? anonymousUrl(metadata.finalUrl) : undefined;
  const requested = typeof metadata.requestedUrl === "string" ? anonymousUrl(metadata.requestedUrl) : undefined;
  if (!final || !requested || ![canonicalUrl(final.href), canonicalUrl(requested.href)].includes(canonicalUrl(sourceUrl))) return undefined;
  const origin = anonymousUrl(grant.data.provenance.sourceUrl);
  if (!origin) return undefined;
  if (grant.data.kind === "official") return officialHost(final.hostname) && officialHost(requested.hostname) && officialHost(origin.hostname) ? grant.data : undefined;
  if (confirmedDomains && !confirmedDomains.includes(origin.hostname)) return undefined;
  return /^html:(?:a:|document-(?:link|embed):)/u.test(grant.data.provenance.locator) ? grant.data : undefined;
}
