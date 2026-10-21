import assert from 'node:assert/strict';
import test from 'node:test';
import type { AnalysisContext, AnalysisReport, EvidenceCitation, EvidenceFragment, PreparedAnalysis, SourceFact, SourceReadingContext } from '../../../packages/analysis-contracts/src/types.js';
import { ArticleQuotationLimitError, ModelEvidenceSelectionError, articleReadingReference, createEvidenceResolver, createStoredEvidenceReader, evidenceReference, resolveEvidenceSelections, restoreModelEvidenceReference } from './evidence-references.js';

import { publicEvidenceLines } from './privacy.js';
import { redactSensitiveText } from '../../../packages/analysis-contracts/src/validation.js';
import { buildAnalysisInput } from './eve-input.js';
import { buildAnalysisTurn, restoreAnalysisNarrative } from './eve-runner.js';
function fragment(text: string): EvidenceFragment {
  return { id: 'public-fragment', materialId: 'material', sourceVersionId: 'version-2', text, locator: 'body', extractionVersion: 'text-1' };
}
function reference(source: EvidenceFragment, start: number, end: number): string {
  return evidenceReference({ evidenceId: source.id, sourceVersionId: source.sourceVersionId, quote: source.text.slice(start, end), start, end });
}

test('selected long structured source is restored exactly, including UTF-16 boundaries and closing braces', () => {
  const source = fragment(`🏠 ${JSON.stringify({ layouts: Array.from({ length: 180 }, (_, index) => ({ index, price: 60299400, features: ['лифт', 'балкон'] })) })} Конец`);
  const resolve = createEvidenceResolver([source], []);
  const start = 3;
  const end = source.text.length - ' Конец'.length;
  const citation = resolve(restoreModelEvidenceReference(`e0:${start}:${end}`, [source]));
  assert.equal(citation.quote, source.text.slice(start, end));
  assert.equal(citation.quote.endsWith('}'), true);
  assert.equal(citation.start, start);
  assert.equal(citation.end, end);
});

test('references cannot cross source versions or access fragments outside the public allowlist', () => {
  const source = fragment('Публичное основание');
  const selected = reference(source, 0, source.text.length);
  assert.throws(() => createEvidenceResolver([{ ...source, sourceVersionId: 'version-3' }], [])(selected), /Unknown/);
  assert.throws(() => createEvidenceResolver([], [])(selected), /Unknown/);
  const resolve = createEvidenceResolver([source], []);
  assert.throws(() => resolve(reference(source, 0, source.text.length + 1)), /outside/);
  assert.throws(() => resolve(reference(source, 5, 5)), /outside/);
  assert.throws(() => restoreModelEvidenceReference('e1:0:10', [source]), /Unknown snapshot evidence alias/);
  assert.throws(() => resolve(restoreModelEvidenceReference(`e0:0:${source.text.length + 1}`, [source])), /outside/);
  assert.throws(() => resolve(restoreModelEvidenceReference('e0:5:5', [source])), /outside/);
});

test('out-of-range public spans are correctable without granting private-reading coordinates', async () => {
  const context = articleContext();
  context.evidence[0] = { ...context.evidence[0]!, sourceVersionId: 'capture' };
  const source = context.evidence[0]!;
  const privateReadingLength = context.readingContexts[0]!.text.length;
  assert.ok(privateReadingLength > source.text.length);
  const invalid = { reference: reference(source, 0, privateReadingLength) };
  await assert.rejects(resolveEvidenceSelections([invalid], context, undefined), error =>
    error instanceof ModelEvidenceSelectionError && error.selection === invalid
      && error.sourceVersionId === source.sourceVersionId
      && error.message.includes(`public length ${source.text.length}`));

  const valid = { reference: reference(source, 0, source.text.length) };
  const [citation] = await resolveEvidenceSelections([valid], context, undefined);
  assert.deepEqual(citation, {
    evidenceId: source.id, sourceVersionId: source.sourceVersionId, quote: source.text, start: 0, end: source.text.length,
  });
  assert.equal(citation!.quote, source.text.slice(0, source.text.length));
  await assert.rejects(resolveEvidenceSelections([{ reference: 'ev:unknown:0:1' }], context, undefined), error =>
    !(error instanceof ModelEvidenceSelectionError));
  await assert.rejects(resolveEvidenceSelections([{ reference: 'e99:0:1' }], context, undefined), error =>
    !(error instanceof ModelEvidenceSelectionError));
});

test('even a partial personal identifier cannot be selected as public evidence', () => {
  const source = fragment('ИИН 900101300123, БИН 220740026935. Срок 2027 год.');
  const resolve = createEvidenceResolver([source], ['220740026935']);
  const privateStart = source.text.indexOf('900101300123');
  for (const select of [
    (start: number, end: number) => reference(source, start, end),
    (start: number, end: number) => restoreModelEvidenceReference(`e0:${start}:${end}`, [source]),
  ]) {
    assert.throws(() => resolve(select(privateStart, privateStart + 4)), /non-public/);
    assert.throws(() => resolve(select(0, source.text.length)), /non-public/);
    const corporateStart = source.text.indexOf('220740026935');
    assert.equal(resolve(select(corporateStart, corporateStart + 12)).quote, '220740026935');
    const publicStart = source.text.indexOf('Срок');
    assert.equal(resolve(select(publicStart, source.text.length)).quote, 'Срок 2027 год.');
  }
});

test('truncated public pages retain usable evidence when a personal identifier crosses the boundary', () => {
  for (const limit of [10_000, 12_000]) {
    const source = fragment(`${'С'.repeat(limit - 4)}900101300123 Конец`);
    const text = redactSensitiveText(source.text, []).slice(0, limit);
    const lines = publicEvidenceLines(source, text, []);
    const citations = lines.flatMap(line => line.citation ? [line.citation] : []);
    assert.equal(citations.length, 1);
    assert.equal(citations[0]!.end, limit - 4);
    const resolve = createEvidenceResolver([source], []);
    assert.equal(resolve(evidenceReference(citations[0]!)).quote, 'С'.repeat(limit - 4));
    const finalLine = lines.at(-1)!;
    assert.equal(finalLine.citation, null);
    assert.equal('redactedText' in finalLine && finalLine.redactedText, '████');
  }
});

const meaningfulQuote = 'Основание сообщения — ответ городского управления. Подрядчик направил редакции пояснение о сроках проекта.';
function articleContext(): AnalysisContext {
  const scope = { projectId: null, partIds: [], companyBins: [] };
  const source = { ...fragment('Редакция сообщила о начале обсуждения проекта.'), materialId: 'article', sourceVersionId: 'capture' };
  const reading: SourceReadingContext = { materialId: 'article', materialVersionId: 'reading-version', sourceVersionId: 'capture',
    extractionVersion: 'article-parser', contentHash: 'a'.repeat(64), sourceUrl: 'https://publisher.example.test/news/article', title: 'Сохранённая статья',
    authors: ['Редакция'], text: `${source.text}\n\n${'Подробности предыстории обсуждения проекта. '.repeat(120)}\n\n${meaningfulQuote}`,
    quotationPolicy: { maxCharacters: 600, remainingCharacters: 900, attribution: { publisher: 'Тестовое издание', title: 'Сохранённая статья', sourceUrl: 'https://publisher.example.test/news/article', authors: ['Редакция'] } } };
  return { subject: { type: 'material', id: 'article' }, scope, projects: [],
    sourceVersions: [{ id: 'capture', materialId: 'article', contentHash: 'capture-hash', fetchedAt: '2026-10-01T00:00:00Z', issuedAt: null, eventAt: null,
      publishedAt: null, mediaType: 'text/html', sourceUrl: reading.sourceUrl, extractionStatus: 'ready', identityStatus: 'verified', subjects: [{ type: 'material', id: 'article' }], scope, kind: 'news' }],
    materials: [{ id: 'article', title: reading.title, kind: 'news', sourceVersionIds: ['capture'], projectIds: [], companyIds: [] }],
    evidence: [source], readingContexts: [reading], legalChunks: [], previousReport: null, materialReports: [], riskFacts: [], observationCutoffAt: '2026-10-01T00:00:00Z' };
}

test('Luna can select meaningful text beyond the old excerpt and receives only persisted public citation IDs', async () => {
  const context = articleContext();
  const reading = context.readingContexts[0]!;
  assert.ok(reading.text.indexOf(meaningfulQuote) > 4_000);
  assert.equal(context.evidence[0]!.text.includes(meaningfulQuote), false);
  const selection = { readingReference: articleReadingReference(reading), quote: meaningfulQuote };
  let calls = 0;
  const citations = await resolveEvidenceSelections([selection, selection], context, async requests => {
    calls++;
    assert.equal(requests.length, 1);
    assert.equal(requests[0]!.materialVersionId, reading.materialVersionId);
    assert.equal(requests[0]!.contentHash, reading.contentHash);
    const saved = { ...context.evidence[0]!, id: 'persisted-public-quotation', text: meaningfulQuote, origin: 'article_quotation' as const, attribution: reading.quotationPolicy!.attribution };
    context.evidence.push(saved);
    return [{ evidenceId: saved.id, sourceVersionId: saved.sourceVersionId, quote: saved.text, start: 0, end: saved.text.length }];
  });
  assert.equal(calls, 1);
  assert.deepEqual(citations[0], citations[1]);
  assert.equal(createEvidenceResolver(context.evidence, [])(evidenceReference(citations[0]!)).quote, meaningfulQuote);
});

test('selecting an existing public article passage reuses its immutable citation even with no new quotation allowance', async () => {
  const context = articleContext();
  const reading = context.readingContexts[0]!;
  reading.quotationPolicy!.remainingCharacters = 0;
  const existing = context.evidence[0]!;
  const selection = { readingReference: articleReadingReference(reading), quote: existing.text };
  const citations = await resolveEvidenceSelections([selection, selection], context, async () => {
    assert.fail('An already public passage must not be republished');
  });
  const expected = createEvidenceResolver(context.evidence, [])(reference(existing, 0, existing.text.length));
  assert.deepEqual(citations, [expected, expected]);
});

test('a literal passage over the remaining capture allowance is rejected before any publication', async () => {
  const context = articleContext();
  const reading = context.readingContexts[0]!;
  const required = meaningfulQuote.length + 2;
  reading.quotationPolicy!.remainingCharacters = required - 1;
  await assert.rejects(resolveEvidenceSelections([{ readingReference: articleReadingReference(reading), quote: meaningfulQuote }], context, async () => {
    assert.fail('An over-budget batch must not reach publication');
  }), error => error instanceof ArticleQuotationLimitError && error.observed === required && error.limit === required - 1);
});

test('overlapping new passages consume their source union rather than charging the same text twice', async () => {
  const context = articleContext();
  const reading = context.readingContexts[0]!;
  reading.quotationPolicy!.remainingCharacters = meaningfulQuote.length + 2;
  const passages = [meaningfulQuote.slice(0, meaningfulQuote.indexOf('.') + 1), meaningfulQuote];
  const citations = await resolveEvidenceSelections(passages.map(quote => ({ readingReference: articleReadingReference(reading), quote })), context, async requests => {
    return requests.map((request, index) => {
      const saved = { ...context.evidence[0]!, id: `overlapping-quotation-${index}`, text: request.quote };
      context.evidence.push(saved);
      return { evidenceId: saved.id, sourceVersionId: saved.sourceVersionId, quote: saved.text, start: 0, end: saved.text.length };
    });
  });
  assert.deepEqual(citations.map(citation => createEvidenceResolver(context.evidence, [])(evidenceReference(citation)).quote), passages);
});

test('four new short article quotations remain valid alongside an already published excerpt', async () => {
  const context = articleContext();
  const reading = context.readingContexts[0]!;
  const passages = [
    'Дом сдан в эксплуатацию в начале года.',
    'В доме отсутствуют основные коммуникации.',
    'Коммунальные службы проводят пусконаладку.',
    'Подрядчик устраняет недостатки отделки.',
    'Редакция запросила сведения об итогах работ.',
  ];
  reading.text += `\n\n${passages.join('\n\n')}`;
  const selections = passages.map(quote => ({ readingReference: articleReadingReference(reading), quote }));
  const old = context.evidence[0]!;
  const citations = await resolveEvidenceSelections([{ reference: reference(old, 0, old.text.length) }, ...selections.slice(0, 4)], context, async requests => requests.map((request, index) => {
    const saved = { ...old, id: `selected-quotation-${index}`, text: request.quote };
    context.evidence.push(saved);
    return { evidenceId: saved.id, sourceVersionId: saved.sourceVersionId, quote: saved.text, start: 0, end: saved.text.length };
  }));
  assert.deepEqual(citations.map(citation => citation.quote), [old.text, ...passages.slice(0, 4)]);
  const fresh = articleContext();
  fresh.readingContexts[0]!.text = reading.text;
  await assert.rejects(resolveEvidenceSelections(selections, fresh, async () => {
    assert.fail('Excessive selections must not reach publication');
  }), error => error instanceof ArticleQuotationLimitError && error.sourceVersionId === 'capture' && error.observed === 5 && error.limit === 4);
});

test('non-exact, wrong-version, oversized and privacy-boundary selections never reach persistence', async () => {
  let calls = 0;
  const persist = async () => { calls++; return []; };
  const context = articleContext();
  const reading = context.readingContexts[0]!;
  const readingReference = articleReadingReference(reading);
  const nonExact = { readingReference, quote: meaningfulQuote.replace('управления.', 'управления!') };
  await assert.rejects(resolveEvidenceSelections([nonExact], context, persist), error => error instanceof ModelEvidenceSelectionError
    && /exact match/u.test(error.message) && error.sourceVersionId === reading.sourceVersionId && error.selection === nonExact);
  await assert.rejects(resolveEvidenceSelections([{ readingReference: articleReadingReference({ ...reading, sourceVersionId: 'other-capture' }), quote: meaningfulQuote }], context, persist), /Unknown/);
  await assert.rejects(resolveEvidenceSelections([{ readingReference, quote: 'Цитата статьи о событиях. '.repeat(30) }], context, persist), /short supporting/);
  for (const secret of ['person@example.test', '+7 777 123 45 67', '990101123456']) {
    const passage = `Закрытые сведения для связи с участником: ${secret}`;
    reading.text += `\n\n${passage}`;
    await assert.rejects(resolveEvidenceSelections([{ readingReference, quote: passage }], context, persist), /non-public/);
    await assert.rejects(resolveEvidenceSelections([{ readingReference, quote: passage.slice(0, passage.length - Math.floor(secret.length / 2)) }], context, persist), /non-public/);
  }
  delete reading.quotationPolicy;
  await assert.rejects(resolveEvidenceSelections([{ readingReference, quote: meaningfulQuote }], context, persist), /Unknown/);
  assert.equal(calls, 0);
});

test('JSON strings, mixed technical payloads and forged evidence IDs cannot become article quotations', async () => {
  for (const sourceText of [JSON.stringify({ message: meaningfulQuote }), `Вступление к материалу.\n\n${JSON.stringify({ message: meaningfulQuote })}\n\nЗаключение.`]) {
    const context = articleContext();
    const reading = context.readingContexts[0]!;
    reading.text = sourceText;
    await assert.rejects(resolveEvidenceSelections([{ readingReference: articleReadingReference(reading), quote: meaningfulQuote }], context, async () => []), /Technical/);
  }
  const context = articleContext();
  const reading = context.readingContexts[0]!;
  await assert.rejects(resolveEvidenceSelections([{ readingReference: articleReadingReference(reading), quote: meaningfulQuote }], context, async () => [
    { evidenceId: 'forged-private-reading-id', sourceVersionId: reading.sourceVersionId, quote: meaningfulQuote, start: 0, end: meaningfulQuote.length },
  ]), /public evidence lineage/);
});

test('full public news paragraphs yield bounded exact references, not one whole-article quotation', async () => {
  const source = fragment('Редакция подробно описала обсуждение проекта и позицию участников. '.repeat(40));
  const lines = publicEvidenceLines(source, source.text, [], 600);
  const citations = lines.flatMap(line => line.citation ? [line.citation] : []);
  assert.ok(citations.length > 1 && citations.length < 10);
  for (const citation of citations) {
    assert.ok(citation.quote.length <= 600);
    assert.equal(createEvidenceResolver([source], [])(evidenceReference(citation)).quote, citation.quote);
  }
  const context = articleContext();
  context.evidence = [{ ...source, sourceVersionId: 'capture' }];
  await assert.rejects(resolveEvidenceSelections([{ reference: reference(context.evidence[0]!, 0, source.text.length) }], context, undefined), /short supporting/);
});

test('stored citations retain public UTF-16 spans exactly and expose masking only as non-citable context', () => {
  const source = fragment('🏠 Площадь 5045 м².\r\nИИН 900101300123; назначение — строительство жилого комплекса.\nБИН 220740026935.');
  const bins = ['220740026935'];
  const read = createStoredEvidenceReader([source], bins);
  const resolve = createEvidenceResolver([source], bins);
  const whole = { evidenceId: source.id, sourceVersionId: source.sourceVersionId, quote: source.text, start: 0, end: source.text.length };
  const firstEnd = source.text.indexOf('\r\n');
  const first = { ...whole, quote: source.text.slice(0, firstEnd), end: firstEnd };
  assert.deepEqual(read(first), [{ citation: first }]);
  const lines = read(whole);
  assert.ok(lines.some(line => line.citation === null && line.redactedText === '█'.repeat(12)));
  assert.equal(JSON.stringify(lines).includes('900101300123'), false);
  assert.ok(lines.some(line => line.citation?.quote.includes('назначение — строительство жилого комплекса.')));
  assert.ok(lines.some(line => line.citation?.quote.includes('220740026935')));
  for (const line of lines) if (line.citation) assert.deepEqual(resolve(evidenceReference(line.citation)), line.citation);
  const privateStart = source.text.indexOf('900101300123');
  const partial = { ...whole, start: privateStart, end: privateStart + 4, quote: source.text.slice(privateStart, privateStart + 4) };
  assert.deepEqual(read(partial), [{ redactedText: '████', citation: null }]);
});

test('privacy masking and news splitting never repair malformed stored lineage', () => {
  const source = fragment(`ИИН 900101300123. ${'Публичные сведения о строительстве и сроках проекта. '.repeat(40)}`);
  const read = createStoredEvidenceReader([source], []);
  const whole = { evidenceId: source.id, sourceVersionId: source.sourceVersionId, quote: source.text, start: 0, end: source.text.length };
  for (const malformed of [
    { ...whole, evidenceId: 'unknown' },
    { ...whole, sourceVersionId: 'other-version' },
    { ...whole, quote: redactSensitiveText(source.text, []) },
    { ...whole, quote: source.text.replace('сроках', 'ценах') },
    { ...whole, start: 1 },
    { ...whole, end: whole.end + 1 },
  ]) assert.throws(() => read(malformed, 600), /Stored evidence citation mismatches its immutable source/);
  const lines = read(whole, 600);
  assert.ok(lines.some(line => line.citation === null));
  const resolve = createEvidenceResolver([source], []);
  for (const line of lines) if (line.citation) {
    assert.ok(line.citation.quote.length <= 600);
    assert.deepEqual(resolve(evidenceReference(line.citation)), line.citation);
  }
});

test('a public exact span is checked against the complete original, not reclassified in isolation', () => {
  const source = fragment('Публичный номер записи 1234567890123; площадь 5045 м².');
  const start = source.text.indexOf('1234567890123');
  const citation = { evidenceId: source.id, sourceVersionId: source.sourceVersionId, start, end: start + 12, quote: source.text.slice(start, start + 12) };
  assert.notEqual(redactSensitiveText(citation.quote, []), citation.quote);
  assert.deepEqual(createStoredEvidenceReader([source], [])(citation), [{ citation }]);
  assert.deepEqual(createEvidenceResolver([source], [])(evidenceReference(citation)), citation);
});

test('material and aggregate inputs share compact exact citations, every fact value and complete capture lineage', () => {
  const context = articleContext();
  const values = Object.fromEntries(Array.from({ length: 80 }, (_, index) => [`native.field${index}`, `Значение ${index}: площадь, сроки и условия`]));
  const source = { ...context.evidence[0]!, text: JSON.stringify({ ...values, contact: 'private@example.test', cadastralId: '050850911463', area: 5045 }, null, 2) };
  context.evidence = [source];
  context.sourceVersions[0]!.kind = 'document';
  context.readingContexts = [];
  const citationFor = (quote: string): EvidenceCitation => {
    const start = source.text.indexOf(quote);
    assert.ok(start >= 0);
    return { evidenceId: source.id, sourceVersionId: source.sourceVersionId, quote, start, end: start + quote.length };
  };
  const whole = citationFor(source.text);
  const publicCitation = citationFor('\"area\": 5045');
  const lineage = { sourceId: 'native-source', materialId: source.materialId, materialVersionId: 'immutable-material-version',
    sourceVersionId: source.sourceVersionId, extractionVersion: source.extractionVersion, scope: context.scope, group: { kind: 'record' as const, index: 0 } };
  context.sourceFacts = Object.entries(values).map(([key, value]): SourceFact => ({
    ...lineage, key, value, unit: '%', scale: 'точное значение источника',
    evidence: [citationFor(`${JSON.stringify(key)}: ${JSON.stringify(value)}`)],
  }));
  context.sourceFacts.push({ ...lineage, group: { kind: 'land_parcel', index: 1 }, key: 'area', value: '5045', evidence: [publicCitation] });
  const dependency: AnalysisReport = {
    schema_version: '1.0', subject: context.subject, scope: context.scope, language: 'ru', available_languages: ['ru'],
    source_versions: [source.sourceVersionId], generated_at: context.observationCutoffAt, observation_cutoff_at: context.observationCutoffAt,
    rules_version: 'rules', analysis_version: 'analysis', runner_version: 'runner', authored_fixture: false,
    summary: [{ text: 'Источник содержит сведения об участке.', finding_ids: ['area'] }],
    findings: [{ id: 'area', type: 'source_fact', subject: context.subject, scope: context.scope, event_at: null,
      title: 'Площадь участка', explanation: 'В исходной записи указана площадь 5045 м².', evidence: [publicCitation, whole],
      legal: [], legal_conclusion: false, extraction_confidence: 'high' }],
    timeline: [], strengths: [], concerns: [], unknowns: [], contradictions: [], changes_since_previous: [],
    coverage: { checked_source_version_ids: [source.sourceVersionId], earliest_event_at: null, gaps: [], extraction_complete: true, legal_corpus_complete: false },
  };
  context.materialReports = [dependency];
  const prepared: PreparedAnalysis = { context, facts: [{ kind: 'object', value: 'Площадь участка 5045 м².', evidence: whole }],
    excerpts: [{ ...source, text: redactSensitiveText(source.text, []) }], readingContexts: [], relevantLaw: [], warnings: [], extractionFallback: { allowed: false, reason: null } };
  const resolve = createEvidenceResolver([source], []);
  for (const type of ['material', 'project'] as const) {
    const subject = { type, id: type === 'material' ? source.materialId : 'project' };
    const inputPrepared = { ...prepared, context: { ...context, subject } };
    const before = JSON.stringify(inputPrepared);
    const encoded = buildAnalysisInput({ jobId: 'job', subject, sourceVersionIds: [source.sourceVersionId], rulesVersion: 'rules', analysisVersion: 'analysis' }, inputPrepared);
    const input = JSON.parse(encoded);
    assert.equal(JSON.stringify(inputPrepared), before);
    assert.equal(input.sourceFacts.length, 2);
    const unpacked = input.sourceFacts.flatMap(({ facts, scope, ...capture }: { facts: (Pick<SourceFact, 'key' | 'value' | 'unit' | 'scale'> & { evidence: string[] })[]; scope: string }) => facts.map(({ evidence, ...fact }) => ({
      ...capture, scope: input.scopes[scope], ...fact,
      evidence: evidence.map(item => resolve(restoreModelEvidenceReference(item, [source]))),
    })));
    assert.deepEqual(unpacked, context.sourceFacts);
    assert.equal(encoded.includes('private@example.test'), false);
    assert.equal(encoded.includes('050850911463'), false);
    assert.ok(input.facts[0].evidence.some((item: unknown) => typeof item !== 'string'));
    assert.ok(Object.keys(input.evidenceText).every(reference => reference.startsWith('e0:')));
    for (const [selected, quote] of Object.entries(input.evidenceText)) {
      const reference = restoreModelEvidenceReference(selected, [source]);
      assert.equal(resolve(reference).quote, quote);
    }
    const excerptPrefix = input.excerpts[0].evidence;
    const original = input.evidenceOriginals[excerptPrefix];
    assert.equal(original.evidenceId, source.id);
    assert.equal(original.sourceVersionId, source.sourceVersionId);
    assert.equal(original.materialId, source.materialId);
    assert.equal(original.extractionVersion, source.extractionVersion);
    assert.equal(original.totalCharacters, source.text.length);
    for (const selected of input.excerpts[0].lines) if (typeof selected === 'string') {
      const citation = resolve(restoreModelEvidenceReference(selected, [source]));
      const container = Object.entries(input.evidenceText as Record<string, string>).find(([reference]) => {
        const [start, end] = reference.split(':').slice(-2).map(Number);
        return start! <= citation.start && end! >= citation.end;
      });
      assert.ok(container);
      const start = Number(container[0].split(':').at(-2));
      assert.equal(container[1].slice(citation.start - start, citation.end - start), citation.quote);
    }
    assert.equal(input.materialReports.length, type === 'material' ? 0 : 1);
    if (type === 'project') {
      const evidence = input.materialReports[0].findings[0].evidence;
      assert.ok(evidence.some((item: unknown) => typeof item !== 'string'));
      const exact = restoreModelEvidenceReference(evidence[0], [source]);
      assert.deepEqual(resolve(exact), publicCitation);
    }
  }
  const malformed = { ...prepared, context: { ...context, sourceFacts: [{ ...context.sourceFacts[0]!, evidence: [{ ...whole, quote: 'Несуществующая цитата' }] }] } };
  assert.throws(() => buildAnalysisInput({ jobId: 'job', subject: context.subject, sourceVersionIds: [source.sourceVersionId], rulesVersion: 'rules', analysisVersion: 'analysis' }, malformed), /Stored evidence citation mismatches/);
});

test('identical saved reading text is delivered once, without replacing a different original or its immutable metadata', () => {
  const context = articleContext();
  const source = context.evidence[0]!;
  const reading = { ...context.readingContexts[0]!, text: source.text };
  context.readingContexts = [reading];
  const prepared: PreparedAnalysis = { context, facts: [], excerpts: [source], readingContexts: [{ ...reading, truncated: false }],
    relevantLaw: [], warnings: [], extractionFallback: { allowed: false, reason: null } };
  const request = { jobId: 'job', subject: context.subject, sourceVersionIds: [source.sourceVersionId], rulesVersion: 'rules', analysisVersion: 'analysis' };
  const before = JSON.stringify(prepared);
  const input = JSON.parse(buildAnalysisInput(request, prepared));
  assert.equal(JSON.stringify(prepared), before);
  const delivered = input.privateReadingContexts[0];
  assert.equal(delivered.text, undefined);
  assert.equal(delivered.materialVersionId, reading.materialVersionId);
  assert.equal(delivered.extractionVersion, reading.extractionVersion);
  assert.equal(delivered.contentHash, reading.contentHash);
  assert.equal(delivered.totalCharacters, reading.text.length);
  assert.equal(delivered.publication, 'not_permitted');
  assert.deepEqual(delivered.quotationSelection, { readingReference: articleReadingReference(reading), ...reading.quotationPolicy });
  const { evidence, start, end } = delivered.textFromEvidence;
  assert.equal(createEvidenceResolver(context.evidence, [])(restoreModelEvidenceReference(`${evidence}:${start}:${end}`, context.evidence)).quote, reading.text);
  assert.equal(input.evidenceText[`${evidence}:${start}:${end}`], reading.text);
  const different = { ...reading, text: `${source.text}\nДополнительный смысл сохранённого оригинала.` };
  const distinct = JSON.parse(buildAnalysisInput(request, { ...prepared, context: { ...context, readingContexts: [different] },
    readingContexts: [{ ...different, truncated: false }] }));
  assert.equal(distinct.privateReadingContexts[0].text, different.text);
  assert.equal(distinct.privateReadingContexts[0].textFromEvidence, undefined);
});

test('model output restores task identity and exact references, but cannot publish a silent empty narrative', async () => {
  const context = articleContext();
  const source = context.evidence[0]!;
  const prepared: PreparedAnalysis = { context, facts: [], excerpts: [source], readingContexts: [], relevantLaw: [], warnings: [], extractionFallback: { allowed: false, reason: null } };
  const request = { jobId: 'job', subject: context.subject, sourceVersionIds: [source.sourceVersionId], rulesVersion: 'rules', analysisVersion: 'analysis' };
  const emptyNarrative = { findings: [], summary: [], timeline: [], strengths: [], concerns: [], unknowns: [], contradictions: [], changes_since_previous: [],
    coverage: { checked_source_version_ids: ['s0'], earliest_event_at: null, gaps: [], extraction_complete: true, legal_corpus_complete: false } };
  const empty = { ...emptyNarrative, quotations: { q0: [] } };
  const { outputSchema } = buildAnalysisTurn(request, prepared);
  assert.equal(outputSchema.safeParse(empty).success, true);
  const emptyResult = await restoreAnalysisNarrative(request, prepared, empty, undefined);
  assert.equal(emptyResult.success, false);
  for (const selected of [reference(source, 0, source.text.length), `e0:0:${source.text.length}`]) {
    const finding = { id: 'source', type: 'source_fact', event_at: null, title: 'Сообщение редакции', explanation: source.text,
      legal: [], legal_conclusion: false, extraction_confidence: 'high', support: { scope: context.scope, evidence: [{ reference: selected }] } };
    const wire = { ...empty, findings: [finding], summary: [{ text: source.text, finding_ids: [finding.id] }] };
    assert.equal(outputSchema.safeParse(wire).success, true);
    const copiedQuote = { ...wire, findings: [{ ...finding, support: { ...finding.support, evidence: [{ reference: selected, quote: source.text }] } }] };
    assert.equal(outputSchema.safeParse(copiedQuote).success, false);
    const result = await restoreAnalysisNarrative(request, prepared, wire, undefined);
    assert.equal(result.success, true);
    if (result.success) {
      assert.deepEqual(result.data.findings[0]!.subject, request.subject);
      assert.deepEqual(result.data.findings[0]!.scope, context.scope);
      assert.deepEqual(result.data.findings[0]!.evidence, [{ evidenceId: source.id, sourceVersionId: source.sourceVersionId, quote: source.text, start: 0, end: source.text.length }]);
    }
    const obsolete = { ...wire, findings: [{ ...finding, subject: { type: 'material', id: 'model-copied-wrong-id' } }] };
    assert.equal(outputSchema.safeParse(obsolete).success, false);
    assert.equal((await restoreAnalysisNarrative(request, prepared, obsolete, undefined)).success, false);
    await assert.rejects(restoreAnalysisNarrative(request, prepared, { ...wire, findings: [{ ...finding, support: { scope: context.scope,
      evidence: [{ reference: `e0:0:${source.text.length + 1}` }] } }] }, undefined), /outside/);
  }
});

test('a model cannot request more than four new article quotations across findings', async () => {
  const context = articleContext();
  context.readingContexts[0]!.quotationPolicy!.remainingCharacters = 294;
  const reading = context.readingContexts[0]!;
  const prepared: PreparedAnalysis = { context, facts: [], excerpts: context.evidence, readingContexts: [{ ...reading, truncated: false }],
    relevantLaw: [], warnings: [], extractionFallback: { allowed: false, reason: null } };
  const request = { jobId: 'job', subject: context.subject, sourceVersionIds: ['capture'], rulesVersion: 'rules', analysisVersion: 'analysis' };
  const quotation = (quote: string) => ({ readingReference: articleReadingReference(reading), quote });
  const selected = Array.from({ length: 5 }, (_, index) => quotation(meaningfulQuote.slice(index, index + 20)));
  const wire = { quotations: { q0: selected }, findings: [
    { id: 'fact', type: 'source_fact', event_at: null, title: 'Ответ управления', explanation: 'Редакция сообщает об ответе управления.',
      legal: [], legal_conclusion: false, extraction_confidence: 'high', support: { scope: context.scope, evidence: ['q0:0'] } },
  ], summary: [{ text: 'Редакция сообщает об ответе управления.', finding_ids: ['fact'] }], timeline: [], strengths: [], concerns: [], unknowns: [], contradictions: [], changes_since_previous: [],
  coverage: { checked_source_version_ids: ['s0'], earliest_event_at: null, gaps: [], extraction_complete: true, legal_corpus_complete: false } };
  const restored = await restoreAnalysisNarrative(request, prepared, wire, async () => {
    assert.fail('Invalid quotation plans must be rejected before any publication');
  });
  assert.equal(restored.success, false);
});

test('a model can allocate the remaining article allowance to one sufficient quotation', async () => {
  const context = articleContext();
  const reading = context.readingContexts[0]!;
  reading.quotationPolicy!.remainingCharacters = 294;
  const prepared: PreparedAnalysis = { context, facts: [], excerpts: context.evidence, readingContexts: [{ ...reading, truncated: false }],
    relevantLaw: [], warnings: [], extractionFallback: { allowed: false, reason: null } };
  const request = { jobId: 'job', subject: context.subject, sourceVersionIds: ['capture'], rulesVersion: 'rules', analysisVersion: 'analysis' };
  const wire = { quotations: { q0: [{ readingReference: articleReadingReference(reading), quote: meaningfulQuote }] }, findings: [
    { id: 'fact', type: 'source_fact', event_at: null, title: 'Ответ управления', explanation: 'Редакция сообщает об ответе управления.',
      legal: [], legal_conclusion: false, extraction_confidence: 'high', support: { scope: context.scope, evidence: ['q0:0'] } },
  ], summary: [{ text: 'Редакция сообщает об ответе управления.', finding_ids: ['fact'] }], timeline: [], strengths: [], concerns: [], unknowns: [], contradictions: [], changes_since_previous: [],
  coverage: { checked_source_version_ids: ['s0'], earliest_event_at: null, gaps: [], extraction_complete: true, legal_corpus_complete: false } };
  const saved = { ...context.evidence[0]!, id: 'admitted-quotation', text: meaningfulQuote };
  const expected = { evidenceId: saved.id, sourceVersionId: saved.sourceVersionId, quote: meaningfulQuote, start: 0, end: meaningfulQuote.length };
  const restored = await restoreAnalysisNarrative(request, prepared, wire, async () => {
    context.evidence.push(saved);
    return [expected];
  });
  assert.equal(restored.success, true);
  if (restored.success) assert.deepEqual(restored.data.findings[0]!.evidence, [expected]);
});

test('an aggregate article quotation overage identifies the exact selection that crosses the public budget', async () => {
  const context = articleContext();
  const reading = context.readingContexts[0]!;
  reading.quotationPolicy!.remainingCharacters = 100;
  const prepared: PreparedAnalysis = { context, facts: [], excerpts: context.evidence, readingContexts: [{ ...reading, truncated: false }],
    relevantLaw: [], warnings: [], extractionFallback: { allowed: false, reason: null } };
  const request = { jobId: 'job', subject: context.subject, sourceVersionIds: ['capture'], rulesVersion: 'rules', analysisVersion: 'analysis' };
  const quoteBoundary = meaningfulQuote.indexOf('. ');
  const firstQuote = meaningfulQuote.slice(0, quoteBoundary + 1);
  const overBudgetQuote = meaningfulQuote.slice(quoteBoundary + 2);
  const readingReference = articleReadingReference(reading);
  const offendingSelection = { readingReference, quote: overBudgetQuote };
  const wire = { quotations: { q0: [{ readingReference, quote: firstQuote }, offendingSelection] }, findings: [
    { id: 'fact', type: 'source_fact', event_at: null, title: 'Ответ управления', explanation: 'Редакция сообщает об ответе управления.',
      legal: [], legal_conclusion: false, extraction_confidence: 'high', support: { scope: context.scope, evidence: ['q0:0', 'q0:1'] } },
  ], summary: [{ text: 'Редакция сообщает об ответе управления.', finding_ids: ['fact'] }], timeline: [], strengths: [], concerns: [], unknowns: [], contradictions: [], changes_since_previous: [],
  coverage: { checked_source_version_ids: ['s0'], earliest_event_at: null, gaps: [], extraction_complete: true, legal_corpus_complete: false } };
  await assert.rejects(restoreAnalysisNarrative(request, prepared, wire, async () => {
    assert.fail('An over-budget quotation must never reach publication');
  }), error => {
    assert.ok(error instanceof ArticleQuotationLimitError);
    assert.equal(error.observed, firstQuote.length + overBudgetQuote.length + 4);
    assert.equal(error.limit, 100);
    assert.deepEqual(error.selection, offendingSelection);
    return true;
  });
});

test('a finding cannot cite an unselected quotation slot even when the article is allowed', async () => {
  const context = articleContext();
  const prepared: PreparedAnalysis = { context, facts: [], excerpts: context.evidence, readingContexts: [],
    relevantLaw: [], warnings: [], extractionFallback: { allowed: false, reason: null } };
  const request = { jobId: 'job', subject: context.subject, sourceVersionIds: ['capture'], rulesVersion: 'rules', analysisVersion: 'analysis' };
  const wire = { quotations: { q0: [] }, findings: [
    { id: 'fact', type: 'source_fact', event_at: null, title: 'Ответ управления', explanation: 'Редакция сообщает об ответе управления.',
      legal: [], legal_conclusion: false, extraction_confidence: 'high', support: { scope: context.scope, evidence: ['q0:0'] } },
  ], summary: [{ text: 'Редакция сообщает об ответе управления.', finding_ids: ['fact'] }], timeline: [], strengths: [], concerns: [], unknowns: [], contradictions: [], changes_since_previous: [],
  coverage: { checked_source_version_ids: ['s0'], earliest_event_at: null, gaps: [], extraction_complete: true, legal_corpus_complete: false } };
  await assert.rejects(restoreAnalysisNarrative(request, prepared, wire, async () => {
    assert.fail('An unselected quotation cannot be published');
  }), /Quotation q0:0 was not selected/);
});

function publicModelCase(text: string) {
  const context = articleContext();
  const source = { ...context.evidence[0]!, text };
  context.evidence = [source];
  context.sourceVersions[0]!.kind = 'official_notice';
  context.readingContexts = [];
  const prepared: PreparedAnalysis = { context, facts: [], excerpts: [source], readingContexts: [],
    relevantLaw: [], warnings: [], extractionFallback: { allowed: false, reason: null } };
  const request = { jobId: 'job', subject: context.subject, sourceVersionIds: [source.sourceVersionId], rulesVersion: 'rules', analysisVersion: 'analysis' };
  const empty = { quotations: {}, findings: [], summary: [{ text: 'В источнике приведены сведения об объекте.', finding_ids: ['source'] }], timeline: [], strengths: [], concerns: [], unknowns: [], contradictions: [], changes_since_previous: [],
    coverage: { checked_source_version_ids: ['s0'], earliest_event_at: null, gaps: [], extraction_complete: true, legal_corpus_complete: false } };
  const finding = { id: 'source', type: 'source_fact', event_at: null, title: 'Сведения источника', explanation: text,
    legal: [], legal_conclusion: false, extraction_confidence: 'high' };
  return { context, source, prepared, request, empty, finding };
}

test('a coverage-ID correction retains facts instead of accepting the observed all-empty repair', async () => {
  const text = 'Параметры здания: количество этажей — 5.';
  const { context, source, prepared, request, empty, finding } = publicModelCase(text);
  const canonical = 'sv-c1cdd8eb38ea25ccc5d1d5d1fbd12d4267560a2196e5b32f4421a61f72afd539';
  source.sourceVersionId = canonical;
  const originalSource = context.sourceVersions[0]!;
  context.sourceVersions = Array.from({ length: 19 }, (_, index) => ({ ...originalSource,
    id: index === 17 ? canonical : `sv-${index.toString(16).padStart(64, '0')}` }));
  request.sourceVersionIds = context.sourceVersions.map(source => source.id).reverse();
  context.materials[0]!.sourceVersionIds = [...request.sourceVersionIds];
  context.sourceFacts = [{ key: 'no_of_floors', value: '5', group: { kind: 'building', index: 0 }, sourceId: 'test-homeportal',
    materialId: source.materialId, materialVersionId: 'test-material-v2', sourceVersionId: canonical, extractionVersion: 'test-parser',
    scope: context.scope, evidence: [{ evidenceId: source.id, sourceVersionId: canonical, quote: text, start: 0, end: text.length }] }];
  const input = JSON.parse(buildAnalysisInput(request, prepared));
  assert.equal(input.sourceVersions[17].reference, 's17');
  assert.equal(input.sourceVersions[17].id, canonical);
  const anchor = Object.keys(input.evidenceText)[0]!;
  const valid = { ...empty, findings: [{ ...finding, support: { scope: context.scope, evidence: [{ reference: anchor }] } }],
    coverage: { ...empty.coverage, checked_source_version_ids: ['s17', 's2'] } };
  const { outputSchema } = buildAnalysisTurn(request, prepared);
  const misspelled = { ...valid, coverage: { ...valid.coverage, checked_source_version_ids: [`${canonical}0`] } };
  assert.equal(outputSchema.safeParse(misspelled).success, false);
  const emptyRepair = { ...empty, findings: [], summary: [], coverage: { ...empty.coverage,
    checked_source_version_ids: [], extraction_complete: false } };
  assert.equal(outputSchema.safeParse(emptyRepair).success, false);
  assert.equal((await restoreAnalysisNarrative(request, prepared, emptyRepair, undefined)).success, false);
  const concealedFacts = { ...emptyRepair, coverage: { ...emptyRepair.coverage,
    checked_source_version_ids: ['s17'], gaps: ['Для выводов якобы недостаточно сведений.'] } };
  assert.equal((await restoreAnalysisNarrative(request, prepared, concealedFacts, undefined)).success, false);
  const before = JSON.stringify(prepared);
  const restored = await restoreAnalysisNarrative(request, prepared, valid, undefined);
  assert.equal(restored.success, true);
  if (restored.success) {
    assert.deepEqual(restored.data.coverage.checked_source_version_ids, [canonical, context.sourceVersions[2]!.id]);
    assert.equal(restored.data.findings[0]!.explanation, text);
    assert.deepEqual(restored.data.findings[0]!.evidence, context.sourceFacts[0]!.evidence);
    assert.deepEqual(restored.data.summary, valid.summary);
  }
  assert.equal(JSON.stringify(prepared), before);
});

test('a genuine no-facts response may abstain with an explicit incomplete-data explanation, not invented findings', async () => {
  const { context, prepared, request, empty } = publicModelCase('По запросу реестра сведения об объекте не возвращены.');
  const gap = 'Реестр не вернул сведения об объекте; установить его параметры по этому ответу нельзя.';
  const wire = { ...empty, findings: [], summary: [], coverage: { ...empty.coverage, gaps: [gap], extraction_complete: false } };
  const restored = await restoreAnalysisNarrative(request, prepared, wire, undefined);
  assert.equal(restored.success, true);
  if (restored.success) {
    assert.deepEqual(restored.data.findings, []);
    assert.deepEqual(restored.data.summary, []);
    assert.deepEqual(restored.data.coverage.gaps, [gap]);
    assert.equal(restored.data.coverage.extraction_complete, false);
    assert.deepEqual(restored.data.coverage.checked_source_version_ids, [context.sourceVersions[0]!.id]);
  }
});

test('public JSON selections restore exact positioned text across layouts without model-written quotations', async () => {
  const names = ['КГП на ПХВ "Городская больница №4 города Усть-Каменогорска"',
    'КГП на ПХВ «Восточно-Казахстанский областной специализированный медицинский центр»',
    'КГП на ПХВ «Восточно-Казахстанская областная больница»',
    'КГП на ПХВ «Восточно-Казахстанский областной реабилитационный центр»'];
  const record = { city: 'Оскемен', radiusMeters: 2000, distanceMeasure: 'not_computed', count: 4,
    datasetVersions: [{ datasetId: 'pgb_vko', version: 'v2', metadataModifiedAt: '2026-02-18T04:46:19.765Z' }],
    places: names.map(name => ({ name, address: 'Адрес учреждения', distanceMeters: null, details: { Охват: 'Городская выборка' } })) };
  const pretty = JSON.stringify(record, null, 2);
  for (const text of [pretty, JSON.stringify(record), `🏠\r\n${pretty.replace(/\n/g, '\r\n')}`]) {
    const { source, context, prepared, request, empty, finding } = publicModelCase(text);
    const input = JSON.parse(buildAnalysisInput(request, prepared));
    const anchors = Object.entries(input.evidenceText as Record<string, string>);
    assert.equal(anchors.map(([, text]) => text).join(''), text);
    assert.deepEqual(input.excerpts[0].lines, anchors.map(([reference]) => reference));
    const quotes = names.map(name => JSON.stringify(name));
    const wire = { ...empty, findings: [{ ...finding, explanation: `В городской выборке перечислены: ${names.join('; ')}. Расстояния не рассчитаны.`,
      support: { scope: context.scope, evidence: quotes.map(quote => ({ reference: anchors.find(([, text]) => text.includes(quote))![0] })) } }] };
    const restored = await restoreAnalysisNarrative(request, prepared, wire, async () => assert.fail('Existing public facts must not be republished'));
    assert.equal(restored.success, true);
    if (restored.success) for (const [index, citation] of restored.data.findings[0]!.evidence.entries()) {
      const selected = wire.findings[0]!.support.evidence[index]!.reference;
      const [start, end] = selected.split(':').slice(-2).map(Number);
      assert.equal(citation.start, start);
      assert.equal(citation.end, end);
      assert.ok(citation.quote.includes(quotes[index]!));
      assert.equal(text.slice(citation.start, citation.end), citation.quote);
    }
    if (text === pretty) {
      const wrong = ['e0:146:163', 'e0:249:266', 'e0:346:363', 'e0:443:460'];
      const obsolete = { ...wire, findings: [{ ...wire.findings[0]!, support: { scope: context.scope, evidence: wrong } }] };
      assert.equal((await restoreAnalysisNarrative(request, prepared, obsolete, undefined)).success, false);
      const copiedQuotation = { ...wire, findings: [{ ...wire.findings[0]!, support: { scope: context.scope,
        evidence: [{ reference: wrong[0]!, quote: quotes[0]! }] } }] };
      assert.equal((await restoreAnalysisNarrative(request, prepared, copiedQuotation, undefined)).success, false);
    }
  }
});

test('position selection disambiguates repeated text and retains privacy and source-version checks', async () => {
  const { context, source, prepared, request, empty, finding } = publicModelCase('🏠 Северный корпус: площадь 5045 м².\r\nЮжный корпус: площадь 5045 м².');
  const whole = { evidenceId: source.id, sourceVersionId: source.sourceVersionId, quote: source.text, start: 0, end: source.text.length };
  prepared.facts = [{ kind: 'object', value: 'Площади двух корпусов', evidence: whole }];
  const input = JSON.parse(buildAnalysisInput(request, prepared));
  const anchor = input.facts[0].evidence[0];
  const wire = (reference: string) => ({ ...empty, findings: [{ ...finding, support: { scope: context.scope, evidence: [{ reference }] } }] });
  const wholeResult = await restoreAnalysisNarrative(request, prepared, wire(anchor), undefined);
  assert.equal(wholeResult.success, true);
  if (wholeResult.success) assert.deepEqual(wholeResult.data.findings[0]!.evidence, [whole]);
  const quote = 'Южный корпус: площадь 5045 м².';
  const lineAnchor = Object.entries(input.evidenceText as Record<string, string>).find(([, text]) => text.includes(quote))![0];
  const repeatedLiteral = await restoreAnalysisNarrative(request, prepared, wire(lineAnchor), undefined);
  assert.equal(repeatedLiteral.success, true);
  if (repeatedLiteral.success) {
    const citation = repeatedLiteral.data.findings[0]!.evidence[0]!;
    assert.equal(citation.start, source.text.indexOf(quote));
    assert.equal(citation.quote, source.text.slice(citation.start, citation.end));
  }
  const repeatedStart = source.text.indexOf('площадь 5045 м².', source.text.indexOf('Южный'));
  const exact = reference(source, repeatedStart, repeatedStart + 'площадь 5045 м².'.length);
  const selected = await restoreAnalysisNarrative(request, prepared, wire(exact), undefined);
  assert.equal(selected.success, true);
  if (selected.success) assert.equal(selected.data.findings[0]!.evidence[0]!.start, repeatedStart);
  const otherVersion = reference({ ...source, sourceVersionId: 'other-version' }, 0, source.text.length);
  assert.equal((await restoreAnalysisNarrative(request, prepared, wire(otherVersion), undefined)).success, false);
  context.sourceVersions[0]!.identityStatus = 'uncertain';
  assert.equal((await restoreAnalysisNarrative(request, prepared, wire(anchor), undefined)).success, false);

  const privateCase = publicModelCase('ИИН 900101300123.\nПубличный срок: 2027 год.');
  const start = privateCase.source.text.indexOf('900101300123');
  const privateWire = { ...privateCase.empty, findings: [{ ...privateCase.finding, support: { scope: privateCase.context.scope,
    evidence: [{ reference: reference(privateCase.source, start, start + 4) }] } }] };
  await assert.rejects(restoreAnalysisNarrative(privateCase.request, privateCase.prepared, privateWire, undefined), /non-public/);
});

test('corporate facts retain their own sources and scopes when a combined finding is corrected into separate findings', async () => {
  const { context, prepared, request, empty, finding } = publicModelCase('');
  const subject = { type: 'project' as const, id: 'project' };
  const scopes = [{ projectId: null, partIds: [], companyBins: ['190340009596'] }, { projectId: null, partIds: [], companyBins: ['190740008285'] }];
  const texts = ['БИН 190340009596: ТОО «Север». Регистрация 11 марта 2019 года.',
    'БИН 190740008285: ТОО «Юг». Регистрация 16 января 2018 года.'];
  context.subject = subject;
  context.scope = { projectId: subject.id, partIds: [], companyBins: scopes.flatMap(scope => scope.companyBins) };
  context.projects = [{ id: subject.id, name: 'ЖК «Пример»', city: 'Оскемен' }];
  context.evidence = texts.map((text, index) => ({ ...context.evidence[0]!, id: `corporate-${index}`, materialId: `company-${index}`, sourceVersionId: `capture-${index}`, text }));
  const originalSource = context.sourceVersions[0]!;
  context.sourceVersions = context.evidence.map((source, index) => ({ ...originalSource, id: source.sourceVersionId,
    materialId: source.materialId, subjects: [subject], scope: scopes[index]! }));
  prepared.excerpts = context.evidence;
  request.subject = subject;
  request.sourceVersionIds = context.sourceVersions.map(source => source.id);
  const anchors = Object.keys(JSON.parse(buildAnalysisInput(request, prepared)).evidenceText);
  const findings = texts.map((text, index) => ({ ...finding, id: `company-${index}`, explanation: text,
    support: { scope: scopes[index]!, evidence: [{ reference: anchors[index]! }] } }));
  const wire = { ...empty, findings, summary: [{ text: texts.join(' '), finding_ids: findings.map(finding => finding.id) }],
    coverage: { ...empty.coverage, checked_source_version_ids: context.sourceVersions.map((_source, index) => `s${index}`) } };
  const mixed = { ...wire, findings: [{ ...findings[0]!, explanation: texts.join(' '),
    support: { scope: scopes[0]!, evidence: findings.flatMap(finding => finding.support.evidence) } }] };
  assert.equal((await restoreAnalysisNarrative(request, prepared, mixed, undefined)).success, false);
  const restored = await restoreAnalysisNarrative(request, prepared, wire, undefined);
  assert.equal(restored.success, true);
  if (restored.success) for (const [index, finding] of restored.data.findings.entries()) {
    assert.equal(finding.explanation, texts[index]);
    assert.deepEqual(finding.scope, scopes[index]);
    assert.equal(finding.evidence[0]!.sourceVersionId, context.sourceVersions[index]!.id);
    assert.equal(finding.evidence[0]!.quote, texts[index]);
  }
});

test('public positioned spans still obey article per-quote and aggregate limits without persisting new quotations', async () => {
  const first = `Первый абзац. ${'Сведения о сроках проекта. '.repeat(20)}`.trimEnd();
  const second = `Второй абзац. ${'Сведения об участниках. '.repeat(23)}`.trimEnd();
  const { context, source, prepared, request, empty, finding } = publicModelCase(`${first}\n\n${second}`);
  context.sourceVersions[0]!.kind = 'news';
  const anchors = Object.entries(JSON.parse(buildAnalysisInput(request, prepared)).evidenceText as Record<string, string>);
  const selections = [first, second].map(quote => ({ reference: anchors.find(([, text]) => text.includes(quote))![0] }));
  const wire = (evidence: { reference: string }[]) => ({ ...empty, findings: [{ ...finding, support: { scope: context.scope, evidence } }] });
  const valid = await restoreAnalysisNarrative(request, prepared, wire(selections.slice(0, 1)), async () => assert.fail('Public article evidence is already stored'));
  assert.equal(valid.success, true);
  await assert.rejects(restoreAnalysisNarrative(request, prepared, wire(selections), undefined),
    error => error instanceof ArticleQuotationLimitError && error.limit === 1_000);
  await assert.rejects(restoreAnalysisNarrative(request, prepared, wire([{ reference: reference(source, 0, source.text.length) }]), undefined), /short supporting quotation/);
});

test('physical line anchors preserve admitted UTF-16 text and paragraph gaps without exposing omitted continuation', async () => {
  const admitted = `${'Я'.repeat(11_999)}🏠\r\n${'Б'.repeat(11_999)}\r\n\r\nСрок строительства — 2027 год.\n`;
  const { context, source, prepared, request, empty, finding } = publicModelCase(`${admitted}НЕПЕРЕДАННОЕ ПРОДОЛЖЕНИЕ`);
  prepared.excerpts = [{ ...source, text: admitted }];
  const encoded = buildAnalysisInput(request, prepared);
  const input = JSON.parse(encoded);
  assert.equal(encoded.includes('НЕПЕРЕДАННОЕ ПРОДОЛЖЕНИЕ'), false);
  assert.equal(input.excerpts[0].truncated, true);
  const anchors = Object.entries(input.evidenceText as Record<string, string>);
  assert.equal(anchors.map(([, text]) => text).join(''), admitted);
  for (const [reference, text] of anchors) {
    const [start, end] = reference.split(':').slice(-2).map(Number);
    assert.equal(source.text.slice(start, end), text);
    assert.ok(text.length <= 12_000);
    assert.equal(/[\uD800-\uDBFF]$/u.test(text), false);
    assert.equal(/^[\uDC00-\uDFFF]/u.test(text), false);
    assert.equal(text.endsWith('\r') && source.text[end!] === '\n', false);
    assert.ok(end! <= admitted.length);
  }
  const quote = 'Срок строительства — 2027 год.';
  const anchor = anchors.find(([, text]) => text.includes(quote))![0];
  const restored = await restoreAnalysisNarrative(request, prepared, { ...empty, findings: [{ ...finding,
    explanation: quote, support: { scope: context.scope, evidence: [{ reference: anchor }] } }] }, undefined);
  assert.equal(restored.success, true);
  if (restored.success) assert.equal(restored.data.findings[0]!.evidence[0]!.start, source.text.indexOf(quote));
});

test('whitespace-only PDF fragments do not block meaningful immutable evidence', async () => {
  const quote = 'Срок строительства — 2027 год.';
  for (const whitespace of ['', ' ', '\t\r\n\u00a0\ufeff']) {
    const { context, source, prepared, request, empty, finding } = publicModelCase(quote);
    const blank = { ...source, id: 'blank-pdf-object', text: whitespace };
    context.evidence = [blank, source];
    prepared.excerpts = [blank, source];
    const before = JSON.stringify(prepared);
    const input = JSON.parse(buildAnalysisInput(request, prepared));
    assert.deepEqual(input.excerpts[0].lines, []);
    const [reference, text] = Object.entries(input.evidenceText as Record<string, string>)[0]!;
    assert.equal(text, quote);
    const wire = { ...empty, findings: [{ ...finding,
      support: { scope: context.scope, evidence: [{ reference }] } }] };
    const restored = await restoreAnalysisNarrative(request, prepared, wire, undefined);
    assert.equal(restored.success, true);
    if (restored.success) assert.deepEqual(restored.data.findings[0]!.evidence, [{
      evidenceId: source.id, sourceVersionId: source.sourceVersionId, quote, start: 0, end: quote.length,
    }]);
    const blankSelection = { ...wire, findings: [{ ...wire.findings[0]!, support: { scope: context.scope,
      evidence: [{ reference: 'e0:0:1' }] } }] };
    await assert.rejects(restoreAnalysisNarrative(request, prepared, blankSelection, undefined));
    assert.equal(JSON.stringify(prepared), before);
  }
});
