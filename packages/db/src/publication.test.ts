import assert from 'node:assert/strict';
import test from 'node:test';
import type { SourceReadingContext } from '../../analysis-contracts/src/types.js';
import type { Material, MaterialVersion, Source } from '../../domain/src/index.js';
import { createDemoData } from '../../domain/src/demo.js';
import { createSources } from '../../domain/src/sources.js';
import { articleAttribution, articleQuotationPolicy, publicMaterialTitle, quotationPublicationSize } from './publication.js';

interface QuotedArticleFixture { source: Source; material: Material; version: MaterialVersion; reading: SourceReadingContext }
function quotedArticle(): QuotedArticleFixture {
  const material = createDemoData().materials[0]!;
  material.kind = 'news';
  material.rights = 'public';
  material.sourceId = 'google-news';
  const version = material.versions[0]!;
  const text = 'Редакция сообщила об обсуждении проекта и получила ответ городского управления.';
  version.text = text;
  version.fragments = [{ ...version.fragments[0]!, text, public: true }];
  version.metadata = { publisher: 'Тестовое издание', publisherArticleUrl: 'https://publisher.example.test/article', authors: ['Редакция'],
    textOrigin: 'publisher_article', articleTextAvailable: true, publicTextOnly: true,
    publicProjection: { kind: 'quotation', text, basis: 'Разрешённая короткая цитата с атрибуцией.', sourceUrl: 'https://publisher.example.test/article' } };
  material.versions = [version];
  const source = createSources().find(source => source.id === 'google-news')!;
  const reading: SourceReadingContext = { materialId: material.id, materialVersionId: version.id, sourceVersionId: version.sourceVersionId,
    extractionVersion: 'article-parser', contentHash: 'a'.repeat(64), sourceUrl: 'https://publisher.example.test/article', title: version.title,
    authors: ['Редакция'], text: `${text}\n\n${'Подробности обсуждения проекта и позиции сторон. '.repeat(140)}` };
  return { source, material, version, reading };
}

test('article quotation policy keeps the original attribution and counts already published selections across versions', () => {
  const { source, material, version, reading } = quotedArticle();
  const initial = articleQuotationPolicy(source, material, version, reading)!;
  assert.equal(initial.maxCharacters, 600);
  assert.equal(initial.remainingCharacters, 1_000 - version.text.length);
  assert.equal(initial.attribution.publisher, 'Тестовое издание');
  assert.equal(initial.attribution.sourceUrl, reading.sourceUrl);
  material.versions.push({ ...structuredClone(version), id: 'reextracted-original', version: 2 });
  assert.equal(articleQuotationPolicy(source, material, version, reading)!.remainingCharacters, initial.remainingCharacters);
  const selected = 'Подробности обсуждения проекта и позиции сторон.';
  material.versions.push({ ...structuredClone(version), id: 'selected-quotation', version: 3, text: selected,
    fragments: [{ ...version.fragments[0]!, id: 'selected-evidence', text: selected, origin: 'article_quotation' }] });
  assert.equal(articleQuotationPolicy(source, material, version, reading)!.remainingCharacters, initial.remainingCharacters - selected.length - 2);
  material.versions.push({ ...structuredClone(version), id: 'other-capture', sourceVersionId: 'other-capture', version: 4,
    fragments: [{ ...version.fragments[0]!, id: 'other-evidence', sourceVersionId: 'other-capture', text: 'Другая статья не расходует лимит этой версии.' }] });
  assert.equal(articleQuotationPolicy(source, material, version, reading)!.remainingCharacters, initial.remainingCharacters - selected.length - 2);
});

test('quotation permission does not promote index snippets, advertisements, structured payloads or unattributed articles', () => {
  const denials: ((input: QuotedArticleFixture) => void)[] = [
    ({ source }) => { source.config.publicQuotations = false; },
    ({ material }) => { material.kind = 'advertisement'; },
    ({ material }) => { material.rights = 'restricted'; },
    ({ version }) => { version.metadata!.textOrigin = 'news_index'; },
    ({ version }) => { version.metadata!.articleTextAvailable = false; },
    ({ version }) => { version.metadata!.publicProjection = { kind: 'facts', basis: 'Фактические поля API.' }; },
    ({ version }) => { version.metadata!.authors = ['private@example.test', '+7 777 123 45 67', '990101123456']; },
    ({ reading }) => { reading.text = JSON.stringify({ message: 'Редакция описала событие и назвала источник.' }); },
    ({ reading }) => { reading.sourceUrl = 'https://publisher.example.test/another-article'; },
  ];
  for (const deny of denials) {
    const input = quotedArticle();
    deny(input);
    assert.equal(articleQuotationPolicy(input.source, input.material, input.version, input.reading), undefined);
  }
});

test('the twenty-percent budget is capture-wide and overlapping public text cannot grant another allowance', () => {
  const original = 'А'.repeat(300) + 'Б'.repeat(300) + 'В'.repeat(300) + 'Г'.repeat(300);
  assert.equal(quotationPublicationSize(original, [original.slice(0, 300), original.slice(0, 300)]), 300);
  assert.equal(quotationPublicationSize(original, [original.slice(0, 300), original.slice(200, 500)]), 500);
  const { source, material, version, reading } = quotedArticle();
  reading.text = version.text + ' '.repeat(500);
  const policy = articleQuotationPolicy(source, material, version, reading)!;
  assert.equal(policy.remainingCharacters, Math.max(0, Math.floor(reading.text.length * 0.2) - version.text.length));
});

test('public attribution uses captured publisher URL and removes private author values without rewriting the capture', () => {
  const { version } = quotedArticle();
  version.metadata!.authors = ['Редакция', 'person@example.test', '+7 777 123 45 67', '990101123456'];
  const original = JSON.stringify(version);
  const attribution = articleAttribution(version, 'https://later.example.test/another-article')!;
  assert.equal(attribution.publisher, 'Тестовое издание');
  assert.equal(attribution.sourceUrl, 'https://publisher.example.test/article');
  assert.deepEqual(attribution.authors, ['Редакция']);
  assert.equal(JSON.stringify(version), original);
  version.metadata!.publisher = 'Контакт person@example.test';
  assert.equal(articleAttribution(version), undefined);
});

test('public cadastral titles identify the published record without exposing internal layers or private fields', () => {
  const text = (features: unknown[]) => JSON.stringify({ features });
  const number = '05-085-091-1463';
  const record = { layerRole: 'land_parcel', cadastralId: number, owner: 'ИИН 990101123456' };
  const title = publicMaterialTitle('egkn', 'u_view', text([record]));
  assert.ok(title.includes(number));
  assert.doesNotMatch(title, /u_view|990101123456/u);
  const previous = publicMaterialTitle('egkn', 'u_view', text([{ ...record, cadastralId: '05-085-091-1000' }]));
  assert.ok(previous.includes('05-085-091-1000'));
  assert.equal(previous.includes(number), false);
  const quarter = publicMaterialTitle('egkn', 'uk_05_085', text([{ layerRole: 'cadastral_quarter', cadastralId: number }]));
  assert.doesNotMatch(quarter, /участок/iu);
  assert.equal(publicMaterialTitle('egkn', 'u_view', text([record, record])).includes(number), false);
  for (const invalid of ['', 'not-json', text([{ layerRole: 'land_parcel', cadastralId: 'person@example.test' }]), text([{ layerRole: '__proto__', cadastralId: number }])]) {
    assert.doesNotMatch(publicMaterialTitle('egkn', 'u_view', invalid), /u_view|person@example|990101123456|__proto__/u);
  }
});
