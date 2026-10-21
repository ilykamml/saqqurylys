import assert from "node:assert/strict";
import test from "node:test";
import { publicWebSearchAdapter } from "./adapters/public-web.js";
import { buildMaterialCapture } from "./material-capture.js";
import { instagramPostLinkMatches, isInstagramPost } from "./instagram-post.js";
import { INSTAGRAM_POST_TYPE } from "../../analysis-contracts/src/structured-facts.js";
import { sha256 } from "./hash.js";
import type { FetchedDocument } from "./types.js";
import { normalizeFetchedDocument } from "./common.js";
import { isInstagramInventoryUrl } from "./instagram-gallery.js";
import { extractSocialProfiles } from "./social-profiles.js";

const url = "https://www.instagram.com/reel/DdjN9IPtfyW/";
const target = { projectId: "not-associated", projectName: "PARK LINE", city: "Оскемен", address: "Есенберлина, 56" };
const record = { externalId: sha256(url), url, data: { target } };
const caption = "Дословная подпись издателя\nНесколько объектов, без подтверждения принадлежности.";
const snapshot = { schema: "instagram-post-1", tool: "yt-dlp", toolVersion: "2026.8.19", sourceUrl: url,
  id: "DdjN9IPtfyW", title: "Video by elitstroy.uka", caption, channel: "elitstroy.uka", uploader: "Publisher",
  uploaderId: "49752591044", timestamp: 1789995607,
  cover: { url: "https://cdn.example.org/cover.jpg?token=one", width: 1080, height: 1920 } };
function document(value: unknown = snapshot): FetchedDocument {
  return { url, requestedUrl: url, body: Buffer.from(JSON.stringify(value)), contentType: INSTAGRAM_POST_TYPE,
    fetchedAt: "2026-10-18T00:00:00.000Z", status: 200,
    headers: { "x-saq-capture-origin": "yt-dlp", "x-saq-status-origin": "tool-success-not-publisher-http" } };
}

test("single-post capture is readable caption, truthful tool metadata and unaccepted cover", async () => {
  assert.equal(isInstagramPost(url), true);
  for (const value of ["https://instagram.com/elitstroy.uka/", "https://instagram.com/reel/", "https://instagram.com.evil.org/p/abcdef/", "http://instagram.com/p/abcdef/", "not a URL"]) assert.equal(isInstagramPost(value), false);
  for (const value of ["https://www.instagram.com/zolotoi_kvadrat.kz/reel/DLSX48-NLtT/", "https://www.instagram.com/zolotoi_kvadrat.kz/p/Abcde12345"]) assert.equal(isInstagramPost(value), true);
  const captured = document();
  const fetched = await publicWebSearchAdapter.fetch({ ...record, document: captured }, { signal: AbortSignal.abort() });
  assert.equal(fetched.document, captured, "retained tool metadata must not be reacquired");
  const first = await publicWebSearchAdapter.normalize({ record, access: { status: "available", message: "tool", checkedAt: "now" }, document: document() });
  const second = await publicWebSearchAdapter.normalize({ record, access: { status: "available", message: "tool", checkedAt: "later" },
    document: document({ ...snapshot, cover: { ...snapshot.cover, url: "https://cdn.example.org/cover.jpg?token=two" } }) });
  assert.equal(first.text, caption);
  assert.equal(first.significantHash, second.significantHash);
  assert.equal(first.normalizedHash, second.normalizedHash);
  assert.notEqual(first.rawHash, second.rawHash);
  assert.notEqual(first.identity?.status, "matched");
  assert.equal(first.metadata.rawPublicDisplay, false);
  assert.equal(first.imageCandidates?.[0]?.placement, "unknown");
  assert.equal(first.imageCandidates?.[0]?.provenance.sourceUrl, url);
  const capture = await buildMaterialCapture({ document: document(), normalized: first });
  assert.equal(capture.text, caption);
  assert.equal(capture.images.length, 1);
  assert.equal(capture.images[0]?.width, 1080);
  assert.equal(capture.origin.contentType, INSTAGRAM_POST_TYPE);
  assert.ok(capture.metadata.some(item => JSON.stringify(item).includes("not publisher HTML")));
  for (const [key, rawValue, locator] of [
    ["post:title", snapshot.title, "tool:yt-dlp:title"],
    ["post:channel", snapshot.channel, "tool:yt-dlp:channel"],
    ["post:uploader", snapshot.uploader, "tool:yt-dlp:uploader"],
    ["post:timestamp", String(snapshot.timestamp), "tool:yt-dlp:timestamp"],
  ]) {
    assert.ok(capture.metadata.some(item => item.key === key && item.rawValue === rawValue && item.locator === locator));
  }
});
test("profile-prefixed discovered posts dispatch to Instagram transport instead of generic HTTP", async () => {
  const discoveredUrl = "https://www.instagram.com/zolotoi_kvadrat.kz/reel/DLSX48-NLtT/";
  let genericRequests = 0;
  const fetched = await publicWebSearchAdapter.fetch({ externalId: sha256(discoveredUrl), url: discoveredUrl },
    { http: { async request() { genericRequests++; throw new Error("generic HTTP transport was called"); } }, signal: AbortSignal.abort() });
  assert.equal(genericRequests, 0);
  assert.equal(fetched.access.status, "error");
  assert.equal(fetched.record.url, discoveredUrl);
});

test("machine transcription becomes readable material with distinct provenance and never replaces the caption", async () => {
  const transcript = { status: "ready", sourceUrl: url, provenance: "machine_transcription:faster-whisper", model: "small",
    language: "ru", segments: [{ start: 0, end: 1.2, text: "ЖК Парк Лайн строится." }] } as const;
  const saved = document({ ...snapshot, transcript });
  const normalized = await publicWebSearchAdapter.normalize({ record, access: { status: "available", message: "tool", checkedAt: "now" }, document: saved });
  assert.match(normalized.text, /Машинная транскрипция аудио \(ru\)/u);
  assert.match(normalized.text, /ЖК Парк Лайн строится/u);
  assert.match(normalized.text, new RegExp(caption.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&"), "u"));
  const capture = await buildMaterialCapture({ document: saved, normalized });
  assert.ok(capture.text.includes(caption));
  assert.ok(capture.text.includes("ЖК Парк Лайн строится."));
  assert.ok(capture.blocks.some(block => block.group === "machine_transcription" && block.locator.startsWith("tool:faster-whisper:")));
  assert.ok(capture.metadata.some(field => field.key === "transcription:language" && field.rawValue === "ru"));
});

test("gallery-dl carousel keeps ordered media and tool provenance without automatic identity", async () => {
  const media = [1, 2].map(order => ({ url: `https://cdn.example.org/photo-${order}.jpg`,
    previewUrl: null, order, id: String(order), kind: "image", width: 1080, height: 1350 }));
  const captured = { ...document(), body: Buffer.from(JSON.stringify({ ...snapshot, tool: "gallery-dl",
    toolVersion: "1.32.17", media })), headers: { "x-saq-capture-origin": "gallery-dl",
    "x-saq-status-origin": "tool-success-not-publisher-http" } };
  const fetched = await publicWebSearchAdapter.fetch({ ...record, document: captured }, { signal: AbortSignal.abort() });
  assert.equal(fetched.document, captured, "native carousel inventory must reuse its acquired snapshot");
  const normalized = await normalizeFetchedDocument("public-web-search", fetched, "official_notice");
  assert.deepEqual(normalized.imageCandidates?.map(image => image.url), media.map(image => image.url));
  assert.ok(normalized.imageCandidates?.every(image => image.placement === "unknown" &&
    image.provenance.locator.startsWith("tool:gallery-dl:media:")));
  assert.equal(normalized.dates[0]?.provenance?.locator, "tool:gallery-dl:timestamp");
  const capture = await buildMaterialCapture({ document: captured, normalized });
  assert.equal(capture.text, caption);
  assert.ok(capture.metadata.some(item => item.key === "post:channel" && item.locator === "tool:gallery-dl:channel"));
  assert.notEqual(normalized.identity?.status, "matched");
});

test("ordinary consumers reject foreign, unmarked and source-mismatched Instagram tool snapshots", async () => {
  const foreign = "https://publisher.example.org/post/123";
  for (const forged of [
    { ...document({ ...snapshot, sourceUrl: foreign }), url: foreign, requestedUrl: foreign },
    document({ ...snapshot, sourceUrl: "https://www.instagram.com/reel/AnotherPost/" }),
    { ...document(), headers: {} },
  ]) {
    await assert.rejects(publicWebSearchAdapter.normalize({ record: { ...record, url: forged.url },
      access: { status: "available", message: "Untrusted acquired bytes", checkedAt: "now" }, document: forged }),
    /Instagram tool snapshot provenance mismatch/u);
    await assert.rejects(buildMaterialCapture({ document: forged }), /Instagram tool snapshot provenance mismatch/u);
  }
});

test("common post normalization retains the known Unix publication instant with literal provenance", async () => {
  const normalized = await normalizeFetchedDocument("public-web-search", {
    record, document: document(), access: { status: "available", message: "Retained tool snapshot", checkedAt: "now" },
  }, "project");
  assert.deepEqual(normalized.dates.find(date => date.kind === "published_at"), {
    kind: "published_at", value: new Date(snapshot.timestamp * 1_000).toISOString(), precision: "instant", timeZone: "UTC",
    provenance: { sourceUrl: url, locator: "tool:yt-dlp:timestamp", quote: String(snapshot.timestamp) },
  });
  const unknownDocument = { ...document(), body: Buffer.from(JSON.stringify({ ...snapshot, timestamp: null })) };
  const unknown = await normalizeFetchedDocument("public-web-search", {
    record, document: unknownDocument, access: { status: "available", message: "Unknown timestamp", checkedAt: "now" },
  }, "project");
  assert.equal(unknown.dates.some(date => date.kind === "published_at"), false);
});

test("native inventory admits canonical social accounts and both trailing-slash forms", () => {
  const profile = extractSocialProfiles([{ url: "https://www.instagram.com/an.groups/", text: "Instagram", locator: "html:a:1" }], "https://angroups.kz/")[0]!;
  assert.equal(profile.url, "https://instagram.com/an.groups");
  for (const path of ["/an.groups", "/an.groups/posts", "/stories/an.groups", "/p/Carousel123", "/reel/DdjN9IPtfyW",
    "/zolotoi_kvadrat.kz/p/Carousel123", "/zolotoi_kvadrat.kz/reel/DdjN9IPtfyW"]) {
    for (const suffix of ["", "/"]) assert.equal(isInstagramInventoryUrl(`https://instagram.com${path}${suffix}`), true);
  }
  assert.equal(isInstagramInventoryUrl(profile.url), true);
  for (const value of ["http://instagram.com/an.groups", "https://instagram.com.evil.org/an.groups",
    "https://instagram.com/an.groups/other", "https://instagram.com/an.groups?session=private", "https://instagram.com/an.groups#fragment"]) {
    assert.equal(isInstagramInventoryUrl(value), false);
  }
});

test("captured profile links match the exact canonical Instagram post ID, not an account or namesake", () => {
  const post = "https://www.instagram.com/reel/DeuFnrANQWT/";
  const profile = "https://www.instagram.com/zolotoi_kvadrat.kz/";
  assert.equal(instagramPostLinkMatches(post, "https://www.instagram.com/zolotoi_kvadrat.kz/reel/DeuFnrANQWT/", profile), true);
  assert.equal(instagramPostLinkMatches(post, "https://www.instagram.com/zolotoi_kvadrat.kz/p/DeuFnrANQWT/", profile), true);
  assert.equal(instagramPostLinkMatches(post, "https://www.instagram.com/other.account/reel/DeuFnrANQWT/", profile), false);
  assert.equal(instagramPostLinkMatches(post, "https://www.instagram.com/zolotoi_kvadrat.kz/reel/DifferentPost/", profile), false);
  assert.equal(instagramPostLinkMatches(post, profile, profile), false);
});
