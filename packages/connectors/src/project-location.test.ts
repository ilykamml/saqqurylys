import assert from 'node:assert/strict';
import test from 'node:test';
import { deriveProjectLocationWitnesses, isProjectMediaOnly, matchProjectLocation, type ProjectLocationSource } from './project-location.js';
import type { SourceTarget } from './types.js';
import { publicWebSearchAdapter } from './adapters/public-web.js';

function fixture() {
  const target: SourceTarget = { projectId: 'park', projectName: 'МЖК "PARK LINE"', city: 'Оскемен',
    address: 'г. Усть-Каменогорск, пр. И. Есенберлина, д. 56', developerNames: ['TOO "Elit Stroy Group"'] };
  const nativeUrl = 'https://api.homeportal.kz/api/v1/objects-detail/1505';
  const cardUrl = 'https://krisha.kz/complex/show/ust-kamenogorsk/parkline/';
  const common = { enabled: true, status: 'available', current: true, wholeProjectLink: true, manual: false };
  const sources: ProjectLocationSource[] = [
    { ...common, materialId: 'native', sourceId: 'homeportal-detail', sourceVersionId: 'native-version', sourceUrl: nativeUrl,
      rawHash: 'a'.repeat(64), sourceRawHash: 'a'.repeat(64), provenance: [
        { sourceUrl: nativeUrl, locator: 'json:$.data.basicData.name', quote: target.projectName },
        { sourceUrl: nativeUrl, locator: 'json:$.data.basicData.address', quote: target.address },
        { sourceUrl: nativeUrl, locator: 'json:$.data.basicData.warranty_number', quote: 'KZ25PDD00004205' },
        { sourceUrl: nativeUrl, locator: 'json:$.data.basicData.authority.name', quote: 'Разрешение МИО' },
      ] },
    { ...common, materialId: 'card', sourceId: 'krisha-projects', sourceVersionId: 'card-version', sourceUrl: cardUrl,
      rawHash: 'b'.repeat(64), sourceRawHash: 'b'.repeat(64), provenance: [
        { sourceUrl: 'https://krisha.kz/complex/', locator: 'html:catalogue', quote: 'Discovery only' },
        { sourceUrl: cardUrl, locator: 'json:window.data.complex.name', quote: 'Park Line' },
        { sourceUrl: cardUrl, locator: 'json:window.data.complex.region', quote: 'Усть-Каменогорск' },
        { sourceUrl: cardUrl, locator: 'json:window.data.complex.address', quote: 'Усть-Каменогорск, проспект Каныша Сатпаева, 82/9' },
        { sourceUrl: cardUrl, locator: 'html:.complex-docs .complex-docs__list-item:0', quote: 'Разрешение МИО: KZ25PDD00004205 от 07.10.2026' },
      ] },
  ];
  const text = 'ЖК Park Line в Усть-Каменогорске, проспект Каныша Сатпаева, 82/9, от Elit Stroy Group.';
  return { target, sources, text, url: 'https://homsters.kz/elit-stroy-group/park-line' };
}

test('exact independently acquired document admits project media without changing canonical address or phase scope', () => {
  const { target, sources, text, url } = fixture();
  const before = structuredClone(target);
  const witnesses = deriveProjectLocationWitnesses(target, sources);
  assert.equal(witnesses.length, 1);
  assert.equal(witnesses[0]!.documentIdentifier, 'KZ25PDD00004205');
  assert.deepEqual(witnesses[0]!.sources.map(source => [source.sourceVersionId, source.rawHash]), [['native-version', 'a'.repeat(64)], ['card-version', 'b'.repeat(64)]]);
  const identity = matchProjectLocation(text, target, url, witnesses);
  assert.equal(identity.subject?.id, target.projectId);
  assert.equal(isProjectMediaOnly(identity), true);
  assert.equal(matchProjectLocation(text, target, url).status, 'ambiguous');
  assert.equal(matchProjectLocation(text, { ...target, projectName: 'PARK LINE очередь 2' }, url, witnesses).subject, null);
  assert.deepEqual(target, before);
});

test('revoked, stale, unrelated and mismatched-document captures never derive an address witness', () => {
  const { target, sources } = fixture();
  for (const patch of [{ enabled: false }, { status: 'unavailable' }, { current: false }, { wholeProjectLink: false },
    { manual: true }, { sourceRawHash: 'c'.repeat(64) }, { sourceId: 'unrelated-source' }]) {
    for (const index of [0, 1]) {
      const changed = structuredClone(sources);
      Object.assign(changed[index]!, patch);
      assert.deepEqual(deriveProjectLocationWitnesses(target, changed), [], JSON.stringify({ index, patch }));
    }
  }
  for (const [locator, quote] of [
    ['html:.complex-docs .complex-docs__list-item:0', 'Разрешение МИО: KZ25PDD00004206'],
    ['json:window.data.complex.region', 'Алматы'], ['json:window.data.complex.name', 'Другой ЖК'],
  ]) {
    const changed = structuredClone(sources);
    changed[1]!.provenance.find(proof => proof.locator === locator)!.quote = quote;
    assert.deepEqual(deriveProjectLocationWitnesses(target, changed), []);
  }
});

test('an address witness never replaces the page own name, city, house and developer checks', () => {
  const { target, sources, text, url } = fixture();
  const witnesses = deriveProjectLocationWitnesses(target, sources);
  for (const altered of [text.replace('Park Line', 'Другой ЖК'), text.replace('Усть-Каменогорске', 'Алматы'),
    text.replace('82/9', '82/10'), text.replace('Elit Stroy Group', 'Другая Компания')]) {
    assert.notEqual(matchProjectLocation(altered, target, url, witnesses).status, 'matched', altered);
  }
});

test('acquired publisher metadata can ground media identity omitted by main-text extraction, never an index snippet', async () => {
  const { target, sources, url } = fixture();
  const witnesses = deriveProjectLocationWitnesses(target, sources);
  const description = 'ЖК Park Line в Усть-Каменогорске от Elit Stroy Group.';
  const title = 'ЖК Park Line в Усть-Каменогорске | Купить квартиру от застройщика на Homsters.kz';
  const text = 'Усть-Каменогорск, пр. Каныша Сатпаева, 82/9. Квартиры и общественные пространства. В жилом комплексе предусмотрены удобные планировки, дворовая территория и подземный паркинг.';
  const normalize = (ownDescription: string, current = witnesses) => publicWebSearchAdapter.normalize({
    access: { status: 'available', checkedAt: '2026-10-18T00:00:00Z', message: 'Acquired fixture' },
    record: { externalId: url, url, title, data: { target, indexTitle: title, snippet: description } },
    document: { url, requestedUrl: url, contentType: 'text/html', status: 200, headers: {},
      fetchedAt: '2026-10-18T00:00:00Z', body: new TextEncoder().encode(
        `<html><head><title>${title}</title><meta name="description" content="${ownDescription}"></head><body><article><p>${text}</p><p>Жилой комплекс «Park Line» — представитель комфорт сегмента с удобными планировками и продуманной дворовой территорией.</p></article></body></html>`) },
  }, { settings: { targetProjectLocationWitnesses: current }, permissions: { automatedCollection: false, aiUse: false, publicDisplay: false } });
  const matched = await normalize(description);
  // Like the retained card, main text has a later own-name review but no local name/city pair.
  assert.equal(matchProjectLocation(matched.text, target, url, witnesses).status, 'ambiguous');
  assert.equal(matched.identity?.subject?.id, target.projectId);
  assert.equal(matched.metadata.projectLocationScope, 'project_media_only');
  assert.ok(matched.identity?.evidence.some(proof => proof.sourceUrl === url
    && proof.locator === 'html:meta[name="description"]' && proof.quote === description));
  for (const proof of matched.identity?.evidence ?? []) {
    const span = /^text:offset:(\d+)-(\d+)$/u.exec(proof.locator);
    if (span && proof.sourceUrl === url) assert.equal(matched.text.slice(Number(span[1]), Number(span[2])), proof.quote);
  }
  assert.deepEqual(matched.participants, []);
  assert.equal(matched.dates.some(date => ['planned_completion', 'commissioning_act_date'].includes(date.kind)), false);
  assert.notEqual((await normalize('')).identity?.subject?.id, target.projectId);
  assert.notEqual((await normalize(description, [])).identity?.subject?.id, target.projectId);
  assert.notEqual((await normalize(description.replace('Elit Stroy Group', 'Другая Компания'))).identity?.subject?.id, target.projectId);
});
