import { load } from "cheerio";
import { defaultHttpClient, sourceAccess } from "../common.js";
import { cityAliases } from "../entity-match.js";
import { decodeText } from "../extraction.js";
import { normalizeText, sha256 } from "../hash.js";
import { validatePublicUrl } from "../http.js";
import { extractHtmlImageCandidates } from "../image-candidates.js";
import type { ConnectorContext, FetchedDocument, HttpClient, HttpResult, SourceImageCandidate } from "../types.js";
import { acquire, PUBLIC_WEB_SEARCH_PROVIDERS, searchIndex } from "./public-web.js";

interface Institution {
  id: string;
  category: "school" | "hospital" | "social_construction";
  name: string;
  address: string | null;
  distanceMeters: number | null;
  details: Record<string, string | number>;
  point?: [number, number] | null;
  /** Registry-published website candidates stay private until the actual page passes identity checks. */
  photoSources?: readonly string[];
}
interface PhotoEvidence { sourceUrl: string; locator: string; quote: string; contentHash: string }
export interface InstitutionPhoto {
  url: string;
  sourceUrl: string;
  sourceName: string;
  observedAt: string;
  /** Direct source-attributed display only; uncertain source media is omitted. */
  publication: "external";
  mediaType: "image/jpeg" | "image/png" | "image/webp";
  imageHash: string;
  imageEvidence: { locator: string; description: string };
  identityEvidence: { name: PhotoEvidence; category: PhotoEvidence; address: PhotoEvidence };
  rights: { mode: "source_linked"; license: null; note: string };
}
interface Address { street: string; house: string }
interface PageIdentity { name: PhotoEvidence; category: PhotoEvidence }
const MAX_REQUESTS = 32;
const MAX_PLACES_PER_CATEGORY = 5;
const DEADLINE_MS = 25_000;
const LIMITS = { maxBytes: 2 * 1024 * 1024, maxRedirects: 2, timeoutMs: 7_000, minIntervalMs: 1_000, maxUrlLength: 2_048 };
const RIGHTS_NOTE = "Внешнее изображение сайта учреждения; лицензия на копирование не установлена. Права сохраняются у источника.";
const CATEGORY = { school: /школ|мектеп|school|гимназ|лицей/iu, hospital: /больниц|клиник|госпитал|медицин|реабилитаци|аурухан|hospital|clinic/iu };
const GENERIC = /^(?:Государственная школа|Частная школа|Государственная больница|Социальное строительство)$/u;
const DIRECTORY = /каталог|справочник|отзывы|рейтинг|поиск|новости|directory|listings?|reviews?|search results|\bnews\b/iu;
const BUILDING = /фасад|здани|корпус|ғимарат|facade|façade|exterior|building|campus/iu;
const DECORATION = /logo|логотип|герб|флаг|symbol|flags?|avatar|икон|icon|sprite|banner|аккредитац|сертификат|certificate/iu;
const CONTACT = /контакт|байланыс|contacts?|location|адрес/iu;
const PRIVATE = /[\w.+-]+@[\w.-]+\.[a-z]{2,}|ИИН|\b(?:IIN|e-?mail|director|chairman)\b|ФИО|директор|руководител|телефон|тел\s*[:.]|(?:\d[ ()+.-]*){10,12}|(?:file:\/\/|\/(?:home|tmp|storage|private)\/|[a-z]:\\)/iu;
const STREET_WORDS: Record<string, true> = Object.fromEntries(["пр", "просп", "проспект", "ул", "улица", "дом", "адрес", "даңғылы", "көшесі", "город", "область", "республика", "казахстан"].map(word => [word, true]));

function object(value: unknown): value is Record<string, unknown> { return value !== null && typeof value === "object" && !Array.isArray(value); }
function plain(value: string): string { return value.normalize("NFKC").toLowerCase().replace(/ё/gu, "е").replace(/[^\p{L}\p{N}]+/gu, " ").trim(); }
function safeText(value: unknown, maximum = 800): string | null {
  if (typeof value !== "string") return null;
  const text = normalizeText(value);
  return text && text.length <= maximum && !PRIVATE.test(text) && !/[\u0000-\u001f\u007f]/u.test(text) ? text : null;
}
function safeUrl(value: unknown, base?: string): string | null {
  if (typeof value !== "string" || !value.trim()) return null;
  try {
    const url = validatePublicUrl(new URL(value, base).toString(), undefined, LIMITS.maxUrlLength);
    if (url.protocol !== "https:" || [...url.searchParams.keys()].some(key => /token|secret|password|cookie|session|auth|api.?key|credential/iu.test(key))) return null;
    return url.toString();
  } catch { return null; }
}
function cityMatches(value: string, city: string): boolean {
  const haystack = ` ${plain(value)} `;
  return cityAliases(city).some(alias => haystack.includes(` ${plain(alias)} `));
}
function addressParts(value: string | null, city: string): Address | null {
  if (!value) return null;
  const aliases = cityAliases(city).map(plain);
  const parts = value.replaceAll("\\", "/").split(",").filter(part => !aliases.some(alias => plain(part).includes(alias)));
  const text = parts.join(" ");
  const house = /(?<![\p{L}\p{N}])(\d{1,4}(?:\s*\/\s*\d{1,4})?\s*[a-zа-я]?)(?![\p{L}\p{N}])/iu.exec(text);
  if (!house) return null;
  const words = plain(text.slice(0, house.index)).split(" ").filter(word => word.length > 2 && !Object.hasOwn(STREET_WORDS, word));
  const street = words.at(-1);
  return street ? { street, house: house[1]!.replace(/\s+/gu, "").toLowerCase() } : null;
}
function addressMatches(value: string, address: Address, city: string): boolean {
  if (!cityMatches(value, city)) return false;
  const normalized = value.normalize("NFKC").toLowerCase().replace(/ё/gu, "е").replaceAll("\\", "/");
  const street = new RegExp(`(?<![\\p{L}\\p{N}])${address.street}(?![\\p{L}\\p{N}])`, "gu");
  for (const match of normalized.matchAll(street)) {
    const tail = normalized.slice(match.index! + match[0].length, match.index! + match[0].length + 45);
    const house = /(?<![\p{L}\p{N}])(\d{1,4}(?:\s*\/\s*\d{1,4})?\s*[a-zа-я]?)(?![\p{L}\p{N}])/u.exec(tail);
    if (house && house[1]!.replace(/\s+/gu, "") === address.house) return true;
  }
  return false;
}
function nameMatches(value: string, expected: string): boolean {
  if (GENERIC.test(expected)) return true;
  const number = /№\s*(\d+)/u.exec(expected)?.[1];
  if (number && !new RegExp(`(?:№\\s*|(?<!\\d))${number}(?!\\d)`, "u").test(value)) return false;
  const words = [...new Set(plain(expected).split(" ").filter(word => word.length >= 4).map(word => word.slice(0, 7)))];
  const actual = plain(value).split(" ");
  return words.length > 0 && words.filter(word => actual.some(token => token.startsWith(word))).length >= Math.min(2, words.length);
}
function evidence(document: FetchedDocument, locator: string, quote: string): PhotoEvidence {
  return { sourceUrl: document.url, locator, quote, contentHash: sha256(document.body) };
}
function restricted(document: FetchedDocument): boolean {
  const $ = load(decodeText(document.body));
  const directives = `${document.headers["x-robots-tag"] ?? ""} ${$("meta[name='robots'], meta[name='googlebot']").map((_index, node) => $(node).attr("content") ?? "").get().join(" ")}`;
  return /noimageindex|noarchive|noembed|nosnippet|(?:^|[\s,;])none(?:$|[\s,;])/iu.test(directives)
    || /(?:копирование|использование|перепечатка).{0,70}(?:запрещен|только с.{0,20}разрешени)|(?:do not|may not).{0,40}(?:embed|reproduce|copy)/iu.test($("footer, .copyright, [class*='copyright']").text());
}
function pageIdentity(document: FetchedDocument, place: Institution): PageIdentity | null {
  if (!document.contentType.includes("html") || !safeUrl(document.url) || restricted(document) || place.category === "social_construction") return null;
  const $ = load(decodeText(document.body));
  const name = safeText($("meta[property='og:title']").attr("content") ?? $("title").first().text());
  const description = safeText(load($("meta[property='og:description']").attr("content") ?? $("meta[name='description']").attr("content") ?? "").text());
  const category = [name, description].find(value => value && CATEGORY[place.category as "school" | "hospital"].test(value));
  const brand = normalizeText($("header, .site-name, footer .copyright, footer [class*='copyright']").text());
  const siteName = $("meta[property='og:site_name']").attr("content") ?? "";
  // A listing/news page naming a school is not its own institutional website.
  if (!name || !category || DIRECTORY.test(`${name} ${siteName}`) || !CATEGORY[place.category].test(brand)
    || siteName && !CATEGORY[place.category].test(siteName) && !nameMatches(siteName, name)
    || !nameMatches(`${name} ${description ?? ""}`, place.name)) return null;
  const categoryWord = category.match(/\p{L}+/gu)!.find(word => CATEGORY[place.category as "school" | "hospital"].test(word))!;
  return { name: evidence(document, "html:meta:og:title-or-title", name), category: evidence(document, category === name ? "html:title" : "html:meta:description", categoryWord) };
}
function addressEvidence(document: FetchedDocument, address: Address, city: string): PhotoEvidence | null {
  if (!document.contentType.includes("html") || restricted(document)) return null;
  const $ = load(decodeText(document.body));
  $("script, style, noscript, form, [hidden], [aria-hidden='true']").remove();
  const nodes = $("address, [itemprop='address'], .contact-card p, p, td, [data-col-span], [itemprop='streetAddress']").slice(0, 600);
  for (const [index, node] of nodes.toArray().entries()) {
    const quote = safeText($(node).text());
    if (quote && addressMatches(quote, address, city)) return evidence(document, `html:institution-address:${index}`, quote);
  }
  return null;
}
function contactLinks(document: FetchedDocument): string[] {
  const $ = load(decodeText(document.body));
  return [...new Set($("a[href]").toArray().flatMap(node => {
    const link = $(node);
    const url = safeUrl(link.attr("href"), document.url);
    return url && new URL(url).origin === new URL(document.url).origin && CONTACT.test(`${link.text()} ${new URL(url).pathname}`) ? [url] : [];
  }))].slice(0, 1);
}
function officialLinks(document: FetchedDocument): string[] {
  const $ = load(decodeText(document.body));
  return [...new Set($("a[href]").toArray().flatMap(node => {
    const link = $(node);
    const url = safeUrl(link.attr("href"), document.url);
    return url && new URL(url).origin !== new URL(document.url).origin && /официальный сайт|веб.?сайт|official website|ресми сайт/iu.test(link.text()) ? [url] : [];
  }))].slice(0, 1);
}
function candidates(document: FetchedDocument): { image: SourceImageCandidate; description: string }[] {
  const $ = load(decodeText(document.body));
  // Institution identity does not identify every campus/person mentioned in its news feed.
  $("article, [class*='news'], [class*='related'], [class*='announcement'], [class*='recommend']").remove();
  $("a[href]").each((_index, node) => {
    const url = safeUrl($(node).attr("href"), document.url);
    if (url && /\/(?:news|novosti|articles?|announcement|новости)(?:[/-]|$)/iu.test(new URL(url).pathname)) $(node).remove();
  });
  const images = extractHtmlImageCandidates($.html(), document.url, { placement: "unknown", regionSelector: "main, .main-body, .content" });
  const found = new Map<string, { image: SourceImageCandidate; description: string }>();
  for (const image of images) {
    const url = safeUrl(image.url);
    if (!url || new URL(url).origin !== new URL(document.url).origin) continue;
    let filename = new URL(url).pathname.split("/").at(-1) ?? "";
    try { filename = decodeURIComponent(filename); } catch { continue; }
    const description = safeText([image.alt, image.caption, filename].filter(Boolean).join(" — "));
    if (!description || !BUILDING.test(description) || DECORATION.test(description) || image.width && image.width < 320 || image.height && image.height < 180) continue;
    if (!found.has(url)) found.set(url, { image: { ...image, url }, description });
  }
  // A large or attractive uncaptioned cover is not proof of an institutional photograph.
  return [...found.values()].slice(0, 2);
}
function imageMedia(document: FetchedDocument): InstitutionPhoto["mediaType"] | null {
  const bytes = document.body;
  const mime = document.contentType.split(";")[0];
  if (mime === "image/jpeg" && bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return mime;
  if (mime === "image/png" && bytes.length >= 8 && Buffer.from(bytes.buffer, bytes.byteOffset, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return mime;
  if (mime === "image/webp" && bytes.length >= 12 && Buffer.from(bytes.buffer, bytes.byteOffset, 4).toString("ascii") === "RIFF" && Buffer.from(bytes.buffer, bytes.byteOffset + 8, 4).toString("ascii") === "WEBP") return mime;
  return null;
}

/** Saved DTO projection only. Invalid optional metadata drops the photo, never the institution. No I/O. */
export function publicInstitutionPhoto(value: unknown, place: Institution): InstitutionPhoto | undefined {
  if (!object(value) || place.category === "social_construction" || !object(value.identityEvidence) || !object(value.imageEvidence)) return undefined;
  const url = safeUrl(value.url);
  const sourceUrl = safeUrl(value.sourceUrl);
  const sourceName = safeText(value.sourceName);
  const city = typeof place.details["Город"] === "string" ? place.details["Город"] : "";
  const address = addressParts(place.address, city);
  const description = safeText(value.imageEvidence.description);
  const locator = safeText(value.imageEvidence.locator, 240);
  if (!url || !sourceUrl || !sourceName || !city || !address || !description || !locator || !locator.startsWith("html:")
    || new URL(url).origin !== new URL(sourceUrl).origin || DECORATION.test(description)
    || value.publication !== "external" || !BUILDING.test(description)
    || !["image/jpeg", "image/png", "image/webp"].includes(String(value.mediaType)) || !/^[a-f\d]{64}$/.test(String(value.imageHash))
    || typeof value.observedAt !== "string" || !Number.isFinite(Date.parse(value.observedAt))) return undefined;
  const checked: Partial<Record<"name" | "category" | "address", PhotoEvidence>> = {};
  for (const role of ["name", "category", "address"] as const) {
    const item = value.identityEvidence[role];
    if (!object(item)) return undefined;
    const evidenceUrl = safeUrl(item.sourceUrl);
    const quote = safeText(item.quote);
    const evidenceLocator = safeText(item.locator, 240);
    if (!evidenceUrl || new URL(evidenceUrl).origin !== new URL(sourceUrl).origin || !quote || !evidenceLocator?.startsWith("html:") || !/^[a-f\d]{64}$/.test(String(item.contentHash))) return undefined;
    checked[role] = { sourceUrl: evidenceUrl, quote, locator: evidenceLocator, contentHash: String(item.contentHash) };
  }
  if (checked.name!.quote !== sourceName || !CATEGORY[place.category].test(checked.category!.quote)
    || !nameMatches(`${sourceName} ${checked.category!.quote}`, place.name) || !addressMatches(checked.address!.quote, address, city)) return undefined;
  // Publish only the factual institution category, not an authored description/history paragraph.
  checked.category!.quote = checked.category!.quote.match(/\p{L}+/gu)!.find(word => CATEGORY[place.category as "school" | "hospital"].test(word))!;
  return { url, sourceUrl, sourceName, observedAt: value.observedAt, publication: value.publication as InstitutionPhoto["publication"], mediaType: value.mediaType as InstitutionPhoto["mediaType"],
    imageHash: String(value.imageHash), imageEvidence: { locator, description }, identityEvidence: checked as InstitutionPhoto["identityEvidence"],
    rights: { mode: "source_linked", license: null, note: RIGHTS_NOTE } };
}

/** Collection-only best effort: keyless existing search/read transport; no model, gallery identity, image blobs or read-time requests. */
export async function enrichInstitutionPhotos(places: readonly Institution[], context: ConnectorContext): Promise<Map<string, InstitutionPhoto>> {
  const photos = new Map<string, InstitutionPhoto>();
  if (context.signal?.aborted) return photos;
  const deadline = AbortSignal.timeout(DEADLINE_MS);
  const signal = context.signal ? AbortSignal.any([context.signal, deadline]) : deadline;
  const underlying = context.http ?? defaultHttpClient;
  const cache = new Map<string, Promise<HttpResult>>();
  const disabled = new Set<string>();
  let requests = 0;
  const http: HttpClient = { request(url, options = {}) {
    const previous = cache.get(url);
    if (previous) return previous;
    const hostname = new URL(url).hostname;
    if (signal.aborted || requests >= MAX_REQUESTS || disabled.has(hostname)) return Promise.resolve({ access: sourceAccess("unavailable", "Optional institution image request budget exhausted; institution facts are retained.") });
    requests += 1;
    const pending = underlying.request(url, { ...options, authentication: undefined, signal, limits: LIMITS }).then(result => {
      if (["forbidden", "rate_limited", "needs_authentication", "needs_user_action"].includes(result.access.status)) disabled.add(hostname);
      return result;
    }).catch((): HttpResult => ({ access: sourceAccess("unavailable", "Optional institution image source unavailable; institution facts are retained.") }));
    cache.set(url, pending);
    return pending;
  } };
  // Do not carry data.egov credentials, browser permissions or project identity into web discovery.
  const scoped: ConnectorContext = { http, signal };
  const seen = new Set<string>();
  let osmRequest: Promise<Map<string, string[]>> | undefined;
  async function osmSources(): Promise<Map<string, string[]>> {
    if (osmRequest) return osmRequest;
    osmRequest = (async () => {
      const result = new Map<string, string[]>();
      const located = queue.filter(place => place.point && place.point.every(Number.isFinite) && Math.abs(place.point[0]) <= 180 && Math.abs(place.point[1]) <= 90);
      if (!located.length) return result;
      const circles = located.map(place => `(around:150,${place.point![1]},${place.point![0]})`);
      const query = `[out:json][timeout:5];(${circles.map(circle => `nwr${circle}["website"];nwr${circle}["contact:website"];`).join("")});out center tags 100;`;
      try {
        const response = await http.request("https://maps.mail.ru/osm/tools/overpass/api/interpreter", { method: "POST", body: new URLSearchParams({ data: query }).toString(),
          headers: { "content-type": "application/x-www-form-urlencoded" }, allowedHosts: ["maps.mail.ru"], acceptedMediaTypes: ["application/json"] });
        if (!response.document || response.access.status !== "available") return result;
        const data: unknown = JSON.parse(decodeText(response.document.body));
        if (!object(data) || !Array.isArray(data.elements) || data.elements.length > 100) return result;
        for (const place of located) {
          const city = String(place.details["Город"] ?? "");
          const address = addressParts(place.address, city);
          if (!address) continue;
          const urls: string[] = [];
          for (const element of data.elements) {
            if (!object(element) || !object(element.tags)) continue;
            const tags = element.tags;
            const kind = String(tags.amenity ?? tags.building ?? "");
            if (place.category === "school" ? kind !== "school" : !/^(?:hospital|clinic|doctors)$/u.test(kind)) continue;
            const osmCity = typeof tags["addr:city"] === "string" ? tags["addr:city"] : city;
            if (!addressMatches(`${osmCity}, ${String(tags["addr:street"] ?? "")}, ${String(tags["addr:housenumber"] ?? "")}`, address, city)) continue;
            for (const field of ["website", "contact:website"]) {
              const url = safeUrl(tags[field]);
              if (url && !urls.includes(url)) urls.push(url);
            }
          }
          if (urls.length) result.set(place.id, urls.slice(0, 2));
        }
      } catch { /* OSM is optional discovery only, never institution identity or image licensing proof. */ }
      return result;
    })();
    return osmRequest;
  }
  async function inspect(document: FetchedDocument, place: Institution, city: string, address: Address): Promise<InstitutionPhoto | undefined> {
    const identity = pageIdentity(document, place);
    if (!identity) return undefined;
    let matchedAddress = addressEvidence(document, address, city);
    if (!matchedAddress) for (const contact of contactLinks(document)) {
      const response = await acquire(contact, scoped);
      if (response.document && response.access.status === "available" && new URL(response.document.url).origin === new URL(document.url).origin) {
        // A contact page of a different branch cannot borrow the landing page's institution identity.
        const contactTitle = load(decodeText(response.document.body))("title").text();
        const baseName = identity.name.quote.split(/\s[-–|]\s/u)[0]!;
        if (plain(contactTitle).includes(plain(baseName))) matchedAddress = addressEvidence(response.document, address, city);
      }
    }
    if (!matchedAddress) return undefined;
    for (const candidate of candidates(document)) {
      const response = await http.request(candidate.image.url, { acceptedMediaTypes: ["image/jpeg", "image/png", "image/webp"], allowedHosts: [new URL(document.url).hostname] });
      if (!response.document || response.access.status !== "available" || !safeUrl(response.document.url) || new URL(response.document.url).origin !== new URL(document.url).origin
        || /noimageindex|noarchive|noembed|none/iu.test(response.document.headers["x-robots-tag"] ?? "")) continue;
      const mediaType = imageMedia(response.document);
      if (!mediaType) continue;
      return publicInstitutionPhoto({ url: response.document.url, sourceUrl: document.url, sourceName: identity.name.quote, observedAt: response.document.fetchedAt,
        publication: "external", mediaType, imageHash: sha256(response.document.body), imageEvidence: { locator: candidate.image.provenance.locator, description: candidate.description },
        identityEvidence: { ...identity, address: matchedAddress } }, place);
    }
    return undefined;
  }
  async function enrich(place: Institution): Promise<void> {
    try {
      const city = typeof place.details["Город"] === "string" ? place.details["Город"] : "";
      const address = addressParts(place.address, city);
      if (!city || !address || place.category === "social_construction") return;
      const registryUrls = [...new Set((place.photoSources ?? []).flatMap(value => { const url = safeUrl(value); return url ? [url] : []; }))].slice(0, 2);
      for (const url of registryUrls) {
        const response = await acquire(url, scoped);
        if (response.document && response.access.status === "available") {
          const photo = await inspect(response.document, place, city, address);
          if (photo) { photos.set(place.id, photo); return; }
        }
      }
      for (const url of (await osmSources()).get(place.id) ?? []) {
        if (registryUrls.includes(url)) continue;
        const response = await acquire(url, scoped);
        if (response.document && response.access.status === "available") {
          const photo = await inspect(response.document, place, city, address);
          if (photo) { photos.set(place.id, photo); return; }
        }
      }
      const name = GENERIC.test(place.name) ? place.category === "school" ? "школа" : "больница" : place.name.replace(/^[^«"]*[«"]/u, "").slice(0, 160);
      const query = `${cityAliases(city)[0] ?? city} "${address.street}" "${address.house}" ${name} официальный сайт`;
      for (const provider of PUBLIC_WEB_SEARCH_PROVIDERS) {
        if (provider === "google-web") continue; // This optional photo collector intentionally has no browser permission/context.
        if (signal.aborted || requests >= MAX_REQUESTS) break;
        if (disabled.has(provider)) continue;
        const search = await searchIndex(provider, query, scoped);
        if (search.access.status !== "available") { disabled.add(provider); continue; }
        const hits = search.hits.slice(0, 8).sort((a, b) => Number(cityMatches(`${b.reference.title} ${b.reference.description}`, city)) - Number(cityMatches(`${a.reference.title} ${a.reference.description}`, city)));
        for (const hit of hits.slice(0, 3)) {
          const url = safeUrl(hit.url);
          if (!url || seen.has(`${place.id}:${url}`) || signal.aborted) continue;
          seen.add(`${place.id}:${url}`);
          const response = await acquire(url, scoped);
          if (response.access.status !== "available" || !response.document) continue;
          let photo = await inspect(response.document, place, city, address);
          if (!photo && !pageIdentity(response.document, place)) for (const official of officialLinks(response.document)) {
            const linked = await acquire(official, scoped);
            if (linked.access.status === "available" && linked.document) photo = await inspect(linked.document, place, city, address);
          }
          if (photo) { photos.set(place.id, photo); return; }
        }
      }
    } catch { /* Optional discovery/parsing/transport failure never changes the institution or dataset status. */ }
  }
  const nearby = (["school", "hospital"] as const).map(category => places.filter(place => place.category === category)
    .sort((a, b) => (a.distanceMeters ?? Infinity) - (b.distanceMeters ?? Infinity) || a.id.localeCompare(b.id)).slice(0, MAX_PLACES_PER_CATEGORY));
  const queue: Institution[] = [];
  for (let index = 0; index < MAX_PLACES_PER_CATEGORY; index += 1) for (const group of nearby) if (group[index]) queue.push(group[index]!);
  let next = 0;
  // A slow first school must not starve the next school or the hospital within the shared deadline.
  await Promise.all(Array.from({ length: 3 }, async () => {
    while (!signal.aborted && requests < MAX_REQUESTS && next < queue.length) {
      const place = queue[next++]!;
      await enrich(place);
    }
  }));
  return photos;
}
