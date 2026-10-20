import assert from 'node:assert/strict';
import test from 'node:test';
import { createDemoData } from '../../domain/src/demo.js';
import { projectReport, projectStateReports } from './report-projection.js';
import type { HomeportalRegistryCheck, SourceFact } from '../../analysis-contracts/src/types.js';

test('historical statement projection preserves published payload and every substantive field', () => {
  const report = createDemoData().materials[0]!.report.report!;
  const before = JSON.stringify(report);
  const unknowns = [{ text: report.body.unknowns[0]!.text, finding_ids: [report.body.findings[0]!.id] }];
  const projected = projectReport(report, { unknowns });
  assert.equal(JSON.stringify(report), before);
  assert.notEqual(projected, report);
  assert.deepEqual(projected.body.unknowns[0]!.finding_ids, [report.body.findings[0]!.id]);
  assert.equal(projected.body.findings, report.body.findings);
  assert.equal(projected.body.timeline, report.body.timeline);
  assert.equal(projected.inputVersionIds, report.inputVersionIds);
  const { unknowns: originalUnknowns, ...originalBody } = report.body;
  const { unknowns: projectedUnknowns, ...projectedBody } = projected.body;
  assert.deepEqual(projectedBody, originalBody);
  assert.deepEqual({ ...projected, body: originalBody }, { ...report, body: originalBody });
  assert.equal(projectReport(report, null), report);
});

for (const language of ['ru', 'kk'] as const) {
  test(`persisted demo reports without analysis bodies project legacy strings without mutating history (${language})`, () => {
    const data = createDemoData();
    const entities = [...data.projects, ...data.companies, ...data.materials];
    const reports = entities.flatMap(entity => entity.report.report ? [entity.report.report] : []);
    for (const report of reports) {
      report.body.language = language;
      // JSON persistence predates canonical statement objects; keep the domain contract canonical.
      Object.assign(report.body, { unknowns: report.body.unknowns.map(statement => statement.text) });
    }
    const persisted = JSON.stringify({ ...data, reportArchive: reports, analysisBodies: {} });
    const state: Parameters<typeof projectStateReports>[0] = JSON.parse(persisted);
    const originals = [...state.reportArchive];
    projectStateReports(state);
    for (const [index, original] of originals.entries()) {
      const projected = state.reportArchive[index]!;
      assert.notEqual(projected, original);
      assert.deepEqual(projected.body.unknowns, (original.body.unknowns as unknown as string[]).map(text => ({ text, finding_ids: [] })));
      assert.equal(projected.body.findings, original.body.findings);
      assert.equal(projected.body.timeline, original.body.timeline);
      assert.equal(projected.inputVersionIds, original.inputVersionIds);
      assert.deepEqual({ ...projected, body: { ...projected.body, unknowns: original.body.unknowns } }, original);
      assert.equal(projected.body.language, language);
    }
    assert.deepEqual(originals, JSON.parse(persisted).reportArchive);
    for (const entity of [...state.projects, ...state.companies, ...state.materials]) {
      const report = entity.report.report;
      if (report) assert.deepEqual(report, state.reportArchive.find(item => item.id === report.id));
    }
  });
}

test('analysis links override legacy strings while mixed canonical statements retain their links', () => {
  const report = createDemoData().materials[0]!.report.report!;
  const linked = { text: 'Linked statement', finding_ids: [report.body.findings[0]!.id] };
  Object.assign(report.body, { unknowns: ['Legacy statement', linked] });
  const before = JSON.stringify(report);
  for (const missingBody of [null, undefined]) {
    const projected = projectReport(report, missingBody);
    assert.deepEqual(projected.body.unknowns, [{ text: 'Legacy statement', finding_ids: [] }, linked]);
    assert.equal(projected.body.unknowns[1], linked);
  }
  assert.deepEqual(projectReport(report, { unknowns: [linked] }).body.unknowns, [linked]);
  assert.deepEqual(projectReport(report, { unknowns: [] }).body.unknowns, []);
  assert.equal(JSON.stringify(report), before);
});

test('historical material findings restore independent immutable project scopes by finding ID', () => {
  const report = createDemoData().materials[0]!.report.report!;
  const original = report.body.findings[0]!;
  report.body.findings = [
    { ...original, id: 'park', projectId: null },
    { ...original, id: 'viva', projectId: 'obsolete-scope' },
    { ...original, id: 'unmatched', projectId: 'retained-scope' },
  ];
  // The archived public DTO predates the field; its material subject cannot supply the scope.
  Reflect.deleteProperty(report.body.findings[0]!, 'projectId');
  const analysis = {
    findings: [
      { id: 'viva', scope: { projectId: 'viva-park' } },
      { id: 'park', scope: { projectId: 'park-line' } },
    ],
    unknowns: [{ text: 'Проверить оба ЖК', finding_ids: ['park', 'viva'] }],
  };
  const before = JSON.stringify({ report, analysis });
  const projected = projectReport(report, analysis);
  assert.deepEqual(projected.body.findings.map(finding => [finding.id, finding.projectId]), [
    ['park', 'park-line'], ['viva', 'viva-park'], ['unmatched', 'retained-scope'],
  ]);
  assert.equal(projected.body.findings[2], report.body.findings[2]);
  assert.deepEqual(projected.body.unknowns, analysis.unknowns);
  assert.equal(projected.body.timeline, report.body.timeline);
  assert.equal(JSON.stringify({ report, analysis }), before);
  assert.deepEqual(projectReport(projected, null).body.findings, projected.body.findings);
});

test('missing analysis preserves explicit scopes and only absent legacy fields use subject fallback', () => {
  const report = createDemoData().materials[0]!.report.report!;
  const original = report.body.findings[0]!;
  report.body.findings = [
    { ...original, id: 'project', subject: { type: 'project', id: 'owner' } },
    { ...original, id: 'material' },
    { ...original, id: 'company', subject: { type: 'company', id: 'company' } },
    { ...original, id: 'explicit', projectId: 'explicit-scope' },
    { ...original, id: 'null', subject: { type: 'project', id: 'not-a-fallback' }, projectId: null },
  ];
  for (const finding of report.body.findings.slice(0, 3)) Reflect.deleteProperty(finding, 'projectId');
  const before = JSON.stringify(report);
  for (const analysis of [null, undefined]) {
    const projected = projectReport(report, analysis);
    assert.deepEqual(projected.body.findings.map(finding => finding.projectId), ['owner', null, null, 'explicit-scope', null]);
    assert.equal(JSON.stringify(report), before);
  }
  assert.equal(projectReport(report, { findings: [{ id: 'explicit', scope: { projectId: null } }] }).body.findings[3]!.projectId, null);
});

test('state report reads restore historical scopes in archive and embedded reports without changing inputs', () => {
  const material = createDemoData().materials[0]!;
  const report = material.report.report!;
  const original = report.body.findings[0]!;
  report.body.findings = [{ ...original, id: 'park' }, { ...original, id: 'viva' }];
  for (const finding of report.body.findings) Reflect.deleteProperty(finding, 'projectId');
  const persisted = JSON.stringify({
    reportArchive: [report], projects: [], companies: [], materials: [material],
    analysisBodies: { [report.id]: { findings: [
      { id: 'viva', scope: { projectId: 'viva-park' } },
      { id: 'park', scope: { projectId: 'park-line' } },
    ] } },
  });
  const state: Parameters<typeof projectStateReports>[0] = JSON.parse(persisted);
  const archived = state.reportArchive[0]!;
  const embedded = state.materials[0]!.report.report!;
  projectStateReports(state);
  assert.deepEqual(state.reportArchive[0]!.body.findings.map(finding => finding.projectId), ['park-line', 'viva-park']);
  assert.deepEqual(state.materials[0]!.report.report, state.reportArchive[0]);
  assert.equal(JSON.stringify(archived), JSON.stringify(JSON.parse(persisted).reportArchive[0]));
  assert.equal(JSON.stringify(embedded), JSON.stringify(JSON.parse(persisted).materials[0].report.report));
});

test('historical report projection restores exact selected citation spans without rewriting published history', () => {
  const material = createDemoData().materials[0]!;
  const report = material.report.report!;
  const finding = report.body.findings[0]!;
  const fragment = material.versions[0]!.fragments[0]!;
  const quote = fragment.text.slice(0, 30);
  const evidence = [{ evidenceId: fragment.id, sourceVersionId: fragment.sourceVersionId, quote, start: 0, end: quote.length }];
  const analysis = { findings: [{ id: finding.id, scope: { projectId: finding.projectId }, evidence }] };
  const original = JSON.stringify(report);
  const projected = projectReport(report, analysis);
  assert.deepEqual(projected.body.findings[0]!.evidenceCitations, evidence);
  assert.equal(JSON.stringify(report), original);
  assert.equal(report.body.findings[0]!.evidenceCitations, undefined);
  assert.equal(projectReport(projected, analysis), projected);
});

test('saved machine facts project without depending on narrative and never rewrite the historical payload', () => {
  const material = createDemoData().materials[0]!;
  const report = material.report.report!;
  const version = material.versions[0]!;
  const fragment = version.fragments[0]!;
  const quote = fragment.text.slice(0, 20);
  const fact: SourceFact = { key: 'address', value: 'Сохранённый адрес', group: { kind: 'source', index: 0 }, sourceId: material.sourceId,
    materialId: material.id, materialVersionId: version.id, sourceVersionId: version.sourceVersionId, extractionVersion: version.extractionVersion,
    scope: { projectId: null, partIds: [], companyBins: [] }, evidence: [{ evidenceId: fragment.id, sourceVersionId: fragment.sourceVersionId, quote, start: 0, end: quote.length }] };
  const analysis = { source_facts: [fact] };
  const original = JSON.stringify(report);
  const projected = projectReport(report, analysis);
  assert.deepEqual(projected.body.sourceFacts, [fact]);
  assert.notEqual(projected.body.sourceFacts, analysis.source_facts);
  assert.equal(projected.body.summary, report.body.summary);
  assert.equal(projected.body.findings, report.body.findings);
  assert.equal(JSON.stringify(report), original);
  assert.equal(report.body.sourceFacts, undefined);
  assert.equal(projectReport(projected, analysis), projected);
  assert.equal(projectReport(projected, null), projected);
  projected.body.sourceFacts![0]!.value = 'Изменение только проекции';
  assert.equal(fact.value, 'Сохранённый адрес');
  assert.equal(JSON.stringify(report), original);
});

test('registry projection restores frozen snapshots only while the current source permits public facts', () => {
  const data = createDemoData();
  const report = data.projects[0]!.report.report!;
  const check: HomeportalRegistryCheck = {
    registry: 'khc_housing_portal', projectId: report.subject.id, state: 'not_found',
    checkedAt: report.observationCutoffAt, sourceUrl: 'https://homeportal.kz/ru/projects', query: 'Старый поисковый запрос', cityId: '73',
    reason: 'Сохранённый результат применимой проверки.', provenance: {
      materialId: 'lookup-material', materialVersionId: 'lookup-material-v1', sourceVersionId: 'lookup-source-v1', rawHash: 'a'.repeat(64), locator: 'json:$.data.objects',
    },
  };
  const analysis = { registry_checks: [check] };
  const source = data.sources.find(item => item.id === 'homeportal-search')!;
  const allowed = [{ ...source, adapterId: 'homeportal-search', config: { ...source.config, publicFacts: true } }];
  const revoked = [{ ...source, adapterId: 'homeportal-search', config: { ...source.config, publicFacts: false } }];
  const wrongAdapter = [{ ...source, adapterId: 'homeportal-detail', config: { ...source.config, publicFacts: true } }];
  const wrongSource = [{ ...source, id: 'other-homeportal', adapterId: 'homeportal-search', config: { ...source.config, publicFacts: true } }];
  const before = JSON.stringify({ report, analysis, allowed, revoked });
  const analysisOnly = projectReport(report, analysis, allowed);
  assert.deepEqual(analysisOnly.body.registryChecks, [check]);
  assert.equal(projectReport(report, analysis, revoked).body.registryChecks, undefined);
  assert.deepEqual(projectReport(report, analysis, allowed).body.registryChecks, [check], 'A later permission grant restores the saved snapshot');
  assert.equal(projectReport(report, analysis, []).body.registryChecks, undefined);
  assert.equal(projectReport(report, analysis, wrongAdapter).body.registryChecks, undefined);
  assert.equal(projectReport(report, analysis, wrongSource).body.registryChecks, undefined);

  const payloadOnly = structuredClone(report);
  payloadOnly.body.registryChecks = [check];
  assert.deepEqual(projectReport(payloadOnly, undefined, allowed).body.registryChecks, [check]);
  assert.equal(projectReport(payloadOnly, undefined, revoked).body.registryChecks, undefined);
  assert.deepEqual(projectReport(payloadOnly, undefined, allowed).body.registryChecks, [check]);
  assert.deepEqual(projectReport(report, analysis).body.registryChecks, [check], 'Without live context, archive projection remains frozen');

  assert.equal(analysisOnly.body.riskAssessment, report.body.riskAssessment);
  assert.equal(analysisOnly.observationCutoffAt, report.observationCutoffAt);
  assert.equal(JSON.stringify({ report, analysis, allowed, revoked }), before, 'Projection never mutates payloads, analysis, or current permissions');
  const changedPayload = structuredClone(analysisOnly);
  changedPayload.body.registryChecks![0]!.state = 'found';
  assert.deepEqual(projectReport(changedPayload, analysis, allowed).body.registryChecks, [check], 'Saved analysis remains authoritative');
});
