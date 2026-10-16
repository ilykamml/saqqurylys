import assert from "node:assert/strict";
import test from "node:test";
import { normalizeFetchedDocument } from "./common.js";

async function normalize(footer: string) {
  const url = "https://builder.example/project";
  return normalizeFetchedDocument("developer-page", {
    access: { status: "available", message: "Synthetic captured page", checkedAt: "2026-10-16T10:00:00Z" },
    record: { externalId: url, url, kind: "project" }, document: { url, requestedUrl: url,
      contentType: "text/html", fetchedAt: "2026-10-16T10:00:00Z", status: 200, headers: {},
      body: Buffer.from(`<title>Проверочный ЖК</title><main><p>Жилой комплекс в Оскемене.</p></main><footer>${footer}</footer>`) },
  }, "project");
}

test("explicit public social profiles survive footer extraction without claiming account ownership", async () => {
  const page = await normalize(`<a href="https://www.instagram.com/project.test/?utm_source=site">Instagram</a>
    <a href="https://instagram.com/project.test">Повтор</a>
    <a href="https://t.me/s/project_channel">Telegram</a>
    <a href="https://www.facebook.com/profile.php?id=123456789&amp;fbclid=tracking">Facebook</a>
    <a href="https://www.youtube.com/@ProjectTest">YouTube</a>
    <a href="https://www.tiktok.com/@project.test">TikTok</a>`);
  const profiles = page.metadata.socialProfiles as { url: string; status: string; provenance: { sourceUrl: string; locator: string; quote: string } }[];
  assert.deepEqual(profiles.map(value => value.url), ["https://instagram.com/project.test", "https://t.me/project_channel",
    "https://facebook.com/profile.php?id=123456789", "https://youtube.com/@ProjectTest", "https://tiktok.com/@project.test"]);
  assert.ok(profiles.every(value => value.status === "linked_candidate" && value.provenance.sourceUrl === page.url && value.provenance.locator.startsWith("html:a:")));
  assert.equal(profiles[0]!.provenance.quote, "Instagram");
  assert.equal(page.identity, undefined);
});

test("share links, private invitations, single posts and spoofed social hosts are not profile discoveries", async () => {
  const page = await normalize(`<a href="https://instagram.com.attacker.example/project">Подмена</a>
    <a href="https://instagram.com/p/ABC123">Публикация</a><a href="https://t.me/+privateInvitation">Приглашение</a>
    <a href="https://t.me/share/url?url=https://builder.example">Поделиться</a>
    <a href="https://t.me/project_channel/123">Публикация</a>
    <a href="https://facebook.com/sharer.php?u=https://builder.example">Поделиться</a>
    <a href="https://youtube.com/watch?v=123">Видео</a><a href="https://tiktok.com/@project/video/123">Видео</a>
    <a href="javascript:alert(1)">Скрипт</a>`);
  assert.equal(page.metadata.socialProfiles, undefined);
});

test("changing a linked social account is a source change even when the article text is unchanged", async () => {
  const first = await normalize('<a href="https://t.me/first_channel">Telegram</a>');
  const changed = await normalize('<a href="https://t.me/second_channel">Telegram</a>');
  assert.equal(first.text, changed.text);
  assert.notEqual(first.significantHash, changed.significantHash);
  assert.notEqual(first.normalizedHash, changed.normalizedHash);
});
