import assert from "node:assert/strict";
import test from "node:test";
import { nativeContactWebsitePresence } from "./adapters/public-web-links.js";
import { sha256 } from "./hash.js";
import { projectContactHash, type NativeProjectContact } from "./project-contact.js";
import type { FetchedDocument, SourceIdentityMatch, SourceTarget } from "./types.js";

const target: SourceTarget = { projectId: "fixture-project", projectName: "Cedar Meadow", city: "Astana" };
const url = "https://builder.example.org/projects/cedar-meadow";
const identity: SourceIdentityMatch = { status: "matched", method: "programmatic", subject: { type: "project", id: target.projectId! },
  evidence: [{ sourceUrl: url, locator: "html:h1:0", quote: "Cedar Meadow" }], reasons: ["Synthetic current project identity"] };
const html = '<html><head><title>Cedar Meadow</title></head><body><main><h1>Cedar Meadow</h1><p>Astana</p><a href="https://wa.me/77000000000">Contact</a></main></body></html>';
const document: FetchedDocument = { url, requestedUrl: url, contentType: "text/html", status: 200, fetchedAt: "2026-10-20T12:00:00Z", headers: {}, body: Buffer.from(html) };
const contact: NativeProjectContact = { projectId: target.projectId!, sourceId: "homeportal-detail", sourceVersionId: "sv-native-fixture",
  sourceUrl: "https://api.homeportal.kz/api/v1/objects-detail/900001", rawHash: sha256("native-fixture"),
  locator: "json:$.data.basicData.developerData.phone", hash: projectContactHash("+7 (700) 000-00-00")!, cityNames: ["Astana", "Астана"] };

test("private project contacts compare exact normalized native numbers without accepting foreign or arbitrary identifiers", () => {
  assert.equal(projectContactHash("8 (700) 000-00-00"),contact.hash);
  assert.equal(projectContactHash("7000000000"),contact.hash);
  for (const value of ["+1 700 000 0000", "77000000001", "project77000000000", "77000000000/77000000001", null]) {
    if (value === "77000000001") assert.notEqual(projectContactHash(value),contact.hash);
    else assert.equal(projectContactHash(value),null);
  }
});

test("a project website needs its own project and city plus an independent current native contact, not a copied phone alone", () => {
  const proof = nativeContactWebsitePresence(document,target,identity,[contact]);
  assert.ok(proof);
  assert.equal(proof.originRawHash,contact.rawHash);
  assert.equal(proof.provenance.sourceUrl,contact.sourceUrl);
  assert.equal(proof.provenance.locator,contact.locator);
  assert.equal(proof.nativeContactSupport?.sourceVersionId,contact.sourceVersionId);
  assert.equal(proof.nativeContactSupport?.scope,"whole_complex");
  assert.equal(proof.selfIdentification.rawHash,sha256(document.body));
  assert.equal(proof.selfIdentification.contact?.hash,contact.hash);
  assert.match(proof.selfIdentification.contact!.locator,/^html:a:\d+$/u);
  assert.equal(JSON.stringify(proof).includes("77000000000"),false);
  const changed = (body: string): FetchedDocument => ({ ...document, body: Buffer.from(body) });
  const cms = html.replace("<main>",'<div data-hook="blocks-collection-content-node">Header</div><div data-hook="blocks-collection-content-node">')
    .replace("</main>","</div>").replace("<h1>Cedar Meadow</h1>","<h1>Focus on comfort</h1><p>Cedar Meadow</p>");
  assert.ok(nativeContactWebsitePresence(changed(cms),target,identity,[{ ...contact,cityNames: ["г. Астана","Астана қ."] }]));
  assert.equal(nativeContactWebsitePresence(changed(html.replaceAll("Cedar Meadow","Unrelated contacts")),target,identity,[contact]),undefined);
  assert.equal(nativeContactWebsitePresence(changed(html.replace("Astana","Almaty")),target,identity,[contact]),undefined);
  assert.equal(nativeContactWebsitePresence(document,target,identity,[]),undefined);
  assert.equal(nativeContactWebsitePresence(document,target,undefined,[contact]),undefined);
  assert.equal(nativeContactWebsitePresence(document,target,identity,[{ ...contact,projectId: "other-project" }]),undefined);
  assert.equal(nativeContactWebsitePresence(document,target,identity,[{ ...contact,sourceId: "public-web-search" }]),undefined);
  assert.equal(nativeContactWebsitePresence(document,target,identity,[{ ...contact,sourceUrl: "https://unrelated.example.org/native" }]),undefined);
  assert.equal(nativeContactWebsitePresence(document,target,identity,[{ ...contact,cityNames: ["Almaty"] }]),undefined);
  assert.equal(nativeContactWebsitePresence({ ...document,status: 401 },target,identity,[contact]),undefined);
  assert.equal(nativeContactWebsitePresence(changed(html.replace("<title>Cedar Meadow</title>",'<title>Cedar Meadow</title><meta property="og:type" content="article">')),target,identity,[contact]),undefined);
});
