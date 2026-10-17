import { spawn } from "node:child_process";
import { resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { adapterCapabilities, failedDiscovery, sourceAccess, sourceCoverage } from "./common.js";
import { canonicalJson, contentHashes, sha256 } from "./hash.js";
import { resolvePublicAddresses, validatePublicUrl } from "./http.js";
import { extractStructuredFacts, parseSourceDate } from "./facts.js";
import { matchSourceTarget, sourceTargetFromRecord } from "./entity-match.js";
import { publicFactualProjection } from "./adapters/page.js";
import { advertisementCreativeImageIdentity } from "./advertising-image-identity.js";
import type { ConnectorContext, DiscoveryInput, FetchedDocument, SourceAdapter, SourceImageCandidate, SourceRecord } from "./types.js";
import { findDirectPaymentOffer } from "../../analysis-contracts/src/offer-factors.js";

const transport = "meta-ready-collector";
const coverage = sourceCoverage("Одна ограниченная страница публичной Meta Ads Library, country=KZ; продолжение использует курсор источника.", [
  "Совпадение поиска и Page ID не подтверждают принадлежность рекламы проекту или компании.",
  "Отсутствие результата не доказывает отсутствие рекламы; полнота архива не установлена.",
  "Изображения — кандидаты; загрузка, публичная сеть и права проверяются отдельно.",
]);
const creativeSchema = z.record(z.string(), z.string());
const adSchema = z.object({ id: z.string().regex(/^\d{3,30}$/), page: z.object({ id: z.string().regex(/^\d{1,30}$/), name: z.string() }),
  creatives: z.array(creativeSchema).max(100), delivery_start_time: z.string().nullable(), delivery_stop_time: z.string().nullable(), api_fields: z.record(z.string(), z.unknown()) });
type Ad = z.infer<typeof adSchema>;
const cursorSchema = z.object({ version: z.literal(transport), scope: z.string(), after: z.string().min(1).max(8192), sessionId: z.string().uuid(), collationToken: z.string().uuid() }).strict();
const object = (value: unknown): Record<string, unknown> => value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
const strings = (value: unknown): string[] => typeof value === "string" ? [value] : Array.isArray(value) ? value.flatMap(strings) : Object.values(object(value)).flatMap(strings);
const date = (value: unknown) => typeof value === "number" && value > 0 ? new Date(value * 1000).toISOString() : typeof value === "string" && !Number.isNaN(Date.parse(value)) ? new Date(value).toISOString() : null;
const adUrl = (id: string) => `https://www.facebook.com/ads/library/?id=${id}&country=KZ`;

/** Bind the package projection to this exact native row in the actual source bytes. */
function read(record: SourceRecord, document: FetchedDocument): Ad {
  const url = validatePublicUrl(document.url, ["www.facebook.com"]);
  if (url.pathname !== "/ads/library/" || url.searchParams.get("country") !== "KZ" || record.data?.transport !== transport) throw new Error("Meta capture is not a KZ ready-collector response");
  const ad = adSchema.parse(record.data.metaAd);
  if (record.externalId !== ad.id || record.url !== adUrl(ad.id)) throw new Error("Meta record identity does not match its capture");
  const raw = Buffer.from(document.body).toString("utf8").replace(/^for \(;;\);/, "");
  const root = object(object(JSON.parse(raw)).data);
  const library = object(root.ad_library_main ?? root.adLibraryMain);
  const connection = object(library.search_results_connection ?? library.searchResultsConnection ?? root);
  if (!Array.isArray(connection.edges)) throw new Error("Meta response has no native search connection");
  const rows = connection.edges.flatMap(edge => {
    const node = object(object(edge).node ?? edge);
    return Array.isArray(node.collated_results) ? node.collated_results.map(object) : [];
  });
  const matches = rows.filter(row => String(row.ad_archive_id) === ad.id);
  if (matches.length !== 1) throw new Error("Meta native ID is missing or ambiguous in captured bytes");
  const row = matches[0]!;
  const flattened = { ...object(row.snapshot), ...row };
  if (canonicalJson(flattened) !== canonicalJson(ad.api_fields) || String(flattened.page_id) !== ad.page.id || flattened.page_name !== ad.page.name) throw new Error("Meta package row differs from captured source");
  const literals = new Set(strings(flattened));
  if (ad.creatives.some(c => Object.values(c).some(value => !literals.has(value)))) throw new Error("Meta creative contains text or media absent from its native row");
  if (date(flattened.start_date) !== (ad.delivery_start_time ? new Date(ad.delivery_start_time).toISOString() : null) ||
    date(flattened.end_date) !== (ad.delivery_stop_time ? new Date(ad.delivery_stop_time).toISOString() : null)) throw new Error("Meta delivery dates differ from captured source");
  return ad;
}

class MetaCollectionError extends Error {
  constructor(message: string, readonly httpStatus?: number) { super(message); }
}

async function collect(request: Record<string, unknown>, signal?: AbortSignal): Promise<{ version: string; raw: string; ads: unknown[]; after: string | null }> {
  signal?.throwIfAborted();
  const addresses = await resolvePublicAddresses("www.facebook.com", signal ?? AbortSignal.timeout(60_000));
  const root = process.env.SAQ_ROOT_DIR || process.cwd();
  const { promise, resolve: complete, reject } = Promise.withResolvers<{ version: string; raw: string; ads: unknown[]; after: string | null }>();
  const child = spawn(process.env.META_ADS_PYTHON_EXECUTABLE || resolve(root, ".eve/html-venv/bin/python"), ["-I", resolve(root, "packages/connectors/meta_ads_collect.py")], { shell: false, stdio: ["pipe", "pipe", "pipe"] });
  const chunks: Buffer[] = [];
  let size = 0, stderr = "";
  let failure: Error | undefined;
  const stop = (error: Error) => { failure ??= error; child.kill("SIGKILL"); };
  const abort = () => stop(new Error("Meta collection aborted"));
  signal?.addEventListener("abort", abort, { once: true });
  const timer = setTimeout(() => stop(new Error("Meta collection exceeded 60 seconds")), 60_000);
  child.stdout.on("data", (chunk: Buffer) => { size += chunk.length; if (size > 32 * 1024 * 1024) stop(new Error("Meta output exceeded 32 MiB")); else chunks.push(chunk); });
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk: string) => { stderr = (stderr + chunk).slice(-4096); });
  child.stdin.on("error", () => { /* Early process exit is reported by close. */ });
  child.on("error", error => { failure ??= error; });
  child.on("close", code => {
    clearTimeout(timer); signal?.removeEventListener("abort", abort);
    if (failure) { reject(failure); return; }
    if (code !== 0) { reject(new Error(`META_COLLECTION_FAILED: ${stderr}. Install meta-ads-collector==1.6.0 in .eve/html-venv or set META_ADS_PYTHON_EXECUTABLE.`)); return; }
    try {
      const result = z.union([
        z.object({ version: z.string(), raw: z.string(), ads: z.array(z.unknown()).max(1000), after: z.string().nullable() }),
        z.object({ error: z.object({ message: z.string().max(4096), httpStatus: z.number().int().min(100).max(599).optional() }) }),
      ]).parse(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      if ("error" in result) reject(new MetaCollectionError(result.error.message, result.error.httpStatus));
      else complete(result);
    }
    catch (error) { reject(error); }
  });
  child.stdin.end(JSON.stringify({ ...request, publicAddress: addresses[0]!.address }));
  if (signal?.aborted) abort();
  return promise;
}

export function createMetaAdsAdapter(): SourceAdapter {
  return {
    id: "meta-ads", name: "Meta Ads Library — MetaAdsCollector",
    capabilities: adapterCapabilities({ transports: ["http", "json"], discovery: true, access: "public", coverage: coverage.description,
      rights: { status: "permission_required", note: "Разрешение автоматического сбора не предоставляет права на креативы." }, limitations: coverage.limitations }),
    async discover(input: DiscoveryInput = {}, context?: ConnectorContext) {
      if (!context?.permissions?.automatedCollection) return failedDiscovery(sourceAccess("permission_required", "Рекламный сбор не разрешён в настройках источника."), coverage);
      try {
        const selected = input.advertiserId ?? (input.externalIds?.advertiserId !== undefined ? String(input.externalIds.advertiserId) : undefined);
        let query = input.query?.trim() ?? "";
        if (input.domain || input.externalIds?.domain) throw new Error("Meta search requires query or confirmed Page ID, not domain");
        if (input.url) {
          const url = validatePublicUrl(input.url, ["www.facebook.com", "facebook.com"]);
          if (url.pathname !== "/ads/library/" || url.searchParams.get("country") !== "KZ") throw new Error("Meta URL requires country=KZ");
          if (url.searchParams.has("id")) throw new Error("Ready Meta collection requires a search query or confirmed Page ID; native ad seed URLs are not a search");
          if (query && query !== url.searchParams.get("q")) throw new Error("Meta URL changed selected query");
          query = url.searchParams.get("q")?.trim() ?? query;
          if (url.searchParams.get("view_all_page_id") && url.searchParams.get("view_all_page_id") !== selected) throw new Error("Meta URL Page ID must match selected advertiserId");
        }
        if (selected && (!/^\d{1,30}$/.test(selected) || !context.confirmedAdvertiserIds?.includes(selected))) throw new Error("Meta Page ID is not confirmed in confirmedAdvertiserIds");
        if ((!query && !selected) || query.length > 200 || /[\u0000-\u001f]/.test(query)) return failedDiscovery(sourceAccess("needs_configuration", "Укажите конкретный query или подтверждённый Facebook Page ID."), coverage);
        const scope = sha256(canonicalJson({ query, selected, target: input.target ?? null, country: "KZ" }));
        if (input.cursor && input.cursor.length > 16384) throw new Error("Meta cursor exceeds its budget");
        const continuation = input.cursor ? cursorSchema.parse(JSON.parse(Buffer.from(input.cursor, "base64url").toString("utf8"))) : undefined;
        if (continuation && continuation.scope !== scope) throw new Error("Meta cursor belongs to another search");
        const sessionId = continuation?.sessionId ?? randomUUID(), collationToken = continuation?.collationToken ?? randomUUID();
        const result = await collect({ query, pageIds: selected ? [selected] : undefined, limit: Math.max(1, Math.min(30, input.limit ?? 5)), after: continuation?.after, sessionId, collationToken }, context.signal);
        const source = new URL("https://www.facebook.com/ads/library/");
        source.search = new URLSearchParams({ country: "KZ", active_status: "active", ad_type: "all", ...(selected ? { view_all_page_id: selected } : { q: query }) }).toString();
        const document: FetchedDocument = { body: Buffer.from(result.raw, "base64"), url: source.toString(), requestedUrl: source.toString(), contentType: "application/json", fetchedAt: new Date().toISOString(), status: 200, headers: {} };
        if (document.body.length > 16 * 1024 * 1024) throw new Error("Meta response exceeds 16 MiB");
        const seen = new Set<string>();
        const records = result.ads.map(value => {
          const ad = adSchema.parse(value);
          const record: SourceRecord = { externalId: ad.id, url: adUrl(ad.id), kind: "advertisement", title: `Meta Ads Library — объявление ${ad.id}`,
            data: { transport, metaAd: ad, target: input.target, verifiedFilters: { country: "KZ" }, collectorVersion: result.version }, document };
          read(record, document);
          if (selected && ad.page.id !== selected || seen.has(ad.id)) throw new Error("Meta returned another Page ID or duplicate native ID");
          seen.add(ad.id); return record;
        });
        if (result.after && result.after === continuation?.after) throw new Error("Meta returned a repeated cursor");
        // Collated native edges may contain more ads than first. Keep every returned ad, not an arbitrary first five.
        return { access: sourceAccess("available", records.length ? "Прочитана страница реальных объявлений Meta." : "Поиск вернул пустую страницу; отсутствие рекламы не установлено."), records, coverage,
          ...(result.after ? { nextCursor: Buffer.from(JSON.stringify({ version: transport, scope, after: result.after, sessionId, collationToken })).toString("base64url") } : {}) };
      } catch (error) {
        const httpStatus = error instanceof MetaCollectionError ? error.httpStatus : undefined;
        return failedDiscovery(sourceAccess(context.signal?.aborted ? "unavailable" : httpStatus === 403 ? "forbidden" : "error",
          error instanceof Error ? error.message : "Meta collection failed", { ...(httpStatus === undefined ? {} : { httpStatus }) }), coverage);
      }
    },
    async fetch(record, context) {
      if (!context?.permissions?.automatedCollection) return { access: sourceAccess("permission_required", "Рекламный сбор не разрешён."), record };
      try {
        if (!record.document) throw new Error("Meta requires the actual captured search response; rediscover the selected query");
        const ad = read(record, record.document);
        return { access: sourceAccess("available", "Сохранены исходные байты Meta и конкретный native ID.", { checkedAt: record.document.fetchedAt }), record, document: record.document, payload: ad };
      } catch (error) { return { access: sourceAccess("error", error instanceof Error ? error.message : "Invalid Meta capture"), record }; }
    },
    async normalize(fetched, context) {
      if (!context?.permissions?.automatedCollection || fetched.access.status !== "available" || !fetched.document) throw new Error("Meta capture is unavailable or not permitted");
      const ad = read(fetched.record, fetched.document), sourceUrl = fetched.document.url;
      const text = [...new Set(ad.creatives.flatMap(c => [c.body, c.title, c.description, c.caption].filter((s): s is string => Boolean(s))))].join("\n\n");
      const rawHash = sha256(fetched.document.body), locator = `json:meta-ad:${ad.id}`;
      const provenance = { sourceUrl, locator, quote: text };
      const facts = extractStructuredFacts({ text, sourceUrl: fetched.record.url });
      const paymentOffer = findDirectPaymentOffer(text);
      const dates = [...facts.dates];
      for (const [kind, value] of [["first_shown_at", ad.delivery_start_time], ["last_shown_at", ad.delivery_stop_time]] as const) {
        const parsed = value ? parseSourceDate(value) : null;
        if (parsed) dates.push({ ...parsed, kind, provenance: { sourceUrl, locator: `${locator}/${kind}`, quote: value! } });
      }
      const images: SourceImageCandidate[] = [];
      const destinations = new Set<string>();
      for (const [index, creative] of ad.creatives.entries()) {
        if (creative.link_url) { try { destinations.add(validatePublicUrl(creative.link_url).toString()); } catch { /* Unsafe destination is not followed. */ } }
        for (const field of ["image_url", "thumbnail_url"] as const) {
          const value = creative[field]; if (!value) continue;
          try { images.push({ url: validatePublicUrl(value).toString(), placement: "advertisement", provenance: { sourceUrl,
            locator: `${locator}:creative:${index}:${field}:capture-sha256:${rawHash}`, quote: value } }); } catch { /* No network access to rejected URLs. */ }
        }
      }
      const creativeImageIdentities = [...new Set(images.map(image => advertisementCreativeImageIdentity("meta-ads", image.url)))].sort();
      const semantic = { id: ad.id, text, advertiserId: ad.page.id, advertiserName: ad.page.name, destinations: [...destinations].sort(), firstShownAt: ad.delivery_start_time,
        lastShownAt: ad.delivery_stop_time, dates: dates.map(({ kind, value, precision }) => ({ kind, value, precision })), creativeImageIdentities };
      const target = sourceTargetFromRecord(fetched.record);
      const identityConfirmed = context.confirmedAdvertiserIds?.includes(ad.page.id) === true;
      const publicFacts = publicFactualProjection({ sourceUrl: fetched.record.url, text, dates, participants: facts.participants,
        fields: { creativeId: ad.id, advertiserId: ad.page.id, country: "KZ", identityVerification: identityConfirmed ? "confirmed_account" : "candidate",
          ...(paymentOffer ? { paymentOffer: { quote: paymentOffer.quote, provenance: { sourceUrl: fetched.record.url,
            locator: `${locator}/text:offset:${paymentOffer.start}-${paymentOffer.end}`, quote: paymentOffer.quote } } } : {}) } });
      return { sourceId: "meta-ads", externalId: ad.id, url: fetched.record.url, title: fetched.record.title ?? `Meta Ads Library — объявление ${ad.id}`, kind: "advertisement",
        fetchedAt: fetched.document.fetchedAt, ...contentHashes(fetched.document.body, semantic), parserVersion: "meta-ready-1", text,
        pages: [{ number: 1, text, fragments: text ? [{ text, start: 0, end: text.length, locator }] : [] }], extractionStatus: text ? "ready" : "partial",
        dates, participants: facts.participants, geometries: [], provenance: [provenance], imageCandidates: images,
        ...(target ? { identity: matchSourceTarget(text, target, fetched.record.url, "publication") } : {}),
        metadata: { ...semantic, ...publicFacts, target: target ?? null, sourceUrl, adUrl: fetched.record.url, transport, collectorVersion: fetched.record.data?.collectorVersion,
          verifiedFilters: { country: "KZ" }, identityVerification: identityConfirmed ? "confirmed_account" : "candidate", creativeTextStatus: text ? "source_text" : "not_extracted",
          creativeImageStatus: images.length ? "source_candidates" : "not_extracted", nativeCreativeTextProof: text ? { version: "native-creative-text-1", platform: "meta-ads", nativeId: ad.id,
            advertiserId: ad.page.id, country: "KZ", countryProof: "request:countries=[KZ]", transport, sourceUrl: fetched.record.url, captureUrl: sourceUrl,
            captureRawHash: rawHash, copyTextHash: sha256(text), locator, mode: "source_text" } : null,
          aiUsePermitted: context.permissions.aiUse === true, publicDisplayPermitted: context.permissions.publicDisplay === true, fullArchive: false },
        warnings: [...coverage.limitations, ...(!identityConfirmed ? ["Page ID не подтверждает принадлежность аккаунта компании; текстовая привязка проверяется отдельно."] : [])] };
    },
  };
}
