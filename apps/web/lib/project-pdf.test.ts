import assert from "node:assert/strict";
import test from "node:test";
import { createDemoData } from "../../../packages/domain/src/demo";
import { renderProjectPdf, sourceQrUrl, type ProjectPdfSnapshot } from "./project-pdf";

process.env.REPORT_STAMP_HMAC_SECRET = Buffer.alloc(32, 1).toString("base64");
function snapshot(): ProjectPdfSnapshot {
  const project = structuredClone(createDemoData().projects[0]!);
  project.report.report = null;
  project.overview = null;
  project.parts = [];
  project.deadlines = [];
  project.bases = [];
  return { project, materials: [], images: [], origin: "https://saq.example.org", capturedAt: "2026-10-20T12:00:00Z", reportStamp: { exportId: "test-export", exportDate: "2026-10-20T12:00:00Z", report: null, authorName: "Тестовый автор", authorRole: "admin" } };
}

test("QR destinations preserve source URLs but never internal, credential or attachment destinations", () => {
  for (const url of ["http://localhost:3300/a", "http://127.0.0.1/a", "http://[::1]/a", "https://db.internal/a", "https://staff:secret@source.org/a", "https://source.org/a?token=secret", "file:///a"]) assert.equal(sourceQrUrl(url), null);
  const original = "https://krisha.kz/a/show/1016589610/?utm_source=retained";
  assert.equal(sourceQrUrl(original)?.url, original);
  assert.deepEqual(sourceQrUrl("https://map.gov4c.kz/egkn/?service=WFS&parcel=retained"), { url: "https://map.gov4c.kz/", caption: "QR: главная карты, не запись участка" });
});

test("export without a saved overview renders available saved fields, natural roles and no new narrative", { timeout: 30_000 }, async () => {
  const input = snapshot();
  input.project.risk = null;
  input.project.description = "Компания указана как developerName, другая компания — как authorizedName.";
  const before = JSON.stringify(input);
  const result = await renderProjectPdf(input);
  assert.equal(result.pdf.subarray(0, 5).toString(), "%PDF-");
  assert.ok(result.html.includes("как застройщик"));
  assert.ok(result.html.includes("как уполномоченная компания"));
  assert.equal(/developerName|authorizedName/.test(result.html), false);
  assert.ok(result.html.includes("Сохранённая оценка отсутствует"));
  assert.deepEqual(result.layout.factorStates, []);
  assert.ok(result.layout.pages.every(page => page.outside === 0));
  assert.deepEqual(result.layout.fonts, { golos: true, serif: true });
  assert.equal(result.networkAttempts, 0);
  assert.equal(JSON.stringify(input), before);
});

test("long saved sections and variable exact-version source counts paginate beyond five A4 pages without dropping claims", { timeout: 30_000 }, async () => {
  const input = snapshot();
  input.project.description = "";
  const claims = Array.from({ length: 18 }, (_, index) => ({
    text: `Начало утверждения ${index}. ${"Сохранённые сведения источника о проекте и его характеристиках. ".repeat(index === 0 ? 150 : 18)} Конец утверждения ${index}.`,
    sources: [{ reference: `ref-${index}`, materialId: `material-${index}`, materialVersionId: `material-${index}-v1`, sourceVersionId: `capture-${index}-v1`,
      title: index === 0 ? "Instagram caption 🦉".repeat(40) : index === 1 ? `${"a".repeat(64)}.pdf` : `Источник ${index}, проект`,
      sourceUrl: index === 0 ? "https://www.instagram.com/reel/retained/" : `https://source.example.org/article-${index}?version=original`,
      sourceName: index === 0 ? "Instagram" : "Издатель", scope: { type: "project" as const, id: input.project.id, partIds: [] },
      attribution: index === 0 ? "an.groups" : null, text: "Сохранённый текст", evidence: [], kind: "source_claim" as const }],
  }));
  input.project.overview = { fingerprint: "saved", policyVersion: "project-overview-1", generatedAt: input.capturedAt, model: "retained-fixture",
    usage: { inputTokens: 0, outputTokens: 0, costUsd: 0, durationMs: 0 }, sections: [{ title: "Сохранённые сведения", claims }], contradictions: [], unknowns: [], gaps: [] };
  const before = JSON.stringify(input);
  const result = await renderProjectPdf(input);
  assert.ok(result.layout.pages.length > 5);
  for (let index = 0; index < claims.length; index++) {
    assert.ok(result.html.includes(`Начало утверждения ${index}.`));
    assert.ok(result.html.includes(`Конец утверждения ${index}.`));
    assert.ok(result.sources.some(source => source.materialVersionId === `material-${index}-v1` && source.sourceVersionId === `capture-${index}-v1`));
  }
  assert.equal(result.sources.length, 18);
  assert.equal(result.layout.qrs.length, 18);
  assert.ok(result.layout.pages.every(page => page.outside === 0));
  assert.ok(result.html.includes('data-score="' + input.project.risk!.score + '"'));
  assert.ok(result.html.includes('data-zone="' + input.project.risk!.zone + '"'));
  assert.equal(result.html.includes("Instagram caption"), false);
  assert.equal(result.html.includes("a".repeat(64)), false);
  assert.equal(result.networkAttempts, 0);
  assert.equal(JSON.stringify(input), before);
});

test("context photographs and portrait plans keep their natural frame without empty side bands or cropping", { timeout: 30_000 }, async () => {
  const input = snapshot();
  input.project.description = "";
  input.images = [
    { id: "hero", category: "exterior", width: 900, height: 600 },
    { id: "pending-original", category: null, width: 900, height: 600 },
    { id: "portrait-plan", category: "floorplan", width: 600, height: 900 },
    { id: "context-second", category: "interior", width: 900, height: 600 },
    { id: "landscape-render", category: "render", width: 900, height: 600 },
  ].map(image => ({
    ...image,
    dataUri: "data:image/svg+xml;base64," + Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${image.width}" height="${image.height}"><rect width="100%" height="100%" fill="#8b2539"/><rect x="1" y="1" width="${image.width - 2}" height="${image.height - 2}" fill="#f6f0f1"/></svg>`).toString("base64"),
    origins: [],
  }));
  const before = JSON.stringify(input);
  const result = await renderProjectPdf(input);
  const details = result.layout.images.filter(image => image.contextDetail);
  assert.ok(result.html.includes('data-project-image="pending-original"'));
  assert.ok(result.html.includes('alt="Изображение проекта"'));
  assert.deepEqual(details.map(image => image.id), ["portrait-plan", "landscape-render"]);
  for (const image of details) {
    assert.equal(image.objectFit, "contain");
    assert.ok(Math.abs(image.rect.width / image.rect.height - image.naturalWidth / image.naturalHeight) < .001);
    assert.ok(image.rect.width <= 45 * 96 / 25.4 + .1);
    assert.ok(image.rect.height <= 24 * 96 / 25.4 + .1);
  }
  assert.ok(result.layout.pages.every(page => page.outside === 0));
  assert.equal(result.networkAttempts, 0);
  assert.equal(JSON.stringify(input), before);
});
