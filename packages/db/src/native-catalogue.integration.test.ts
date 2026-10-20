import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { publicWebSearchAdapter } from '../../connectors/src/adapters/public-web.js';
import { extractNativeHousingCatalogue, isNativeHousingCatalogueCard, type NativeHousingCatalogue } from '../../connectors/src/adapters/project-page-facts.js';
import type { ConnectorContext, HttpClient, NormalizedSourceRecord } from '../../connectors/src/types.js';
import { capturedSubjectReview } from '../../../apps/collector/src/test-support/material-review.js';
import { withRiskE2e } from './test-support/risk-e2e-fixture.js';
function setKorterPartStatus(html: string, sourcePartId: string, status: string): string {
  const marker = 'window.INITIAL_STATE = ';
  const start = html.indexOf(marker);
  const end = html.indexOf(';\n', start);
  assert.ok(start >= 0 && end > start, 'The retained Korter capture must contain its native initial state');
  const state = JSON.parse(html.slice(start + marker.length, end)) as Record<string, unknown>;
  const card = state.buildingLandingStore as Record<string, unknown> | undefined;
  const houseRows = (card?.houses as { houses?: unknown[] } | undefined)?.houses;
  const house = houseRows?.map(row => row && typeof row === 'object' ? row as Record<string, unknown> : undefined)
    .find(row => row?.houseId === Number(sourcePartId));
  assert.ok(house, `The retained Korter capture must contain native building ${sourcePartId}`);
  house.constructionStatus = status;
  return `${html.slice(0, start)}${marker}${JSON.stringify(state)}${html.slice(end)}`;
}


/** Retained publisher bytes, fake search/semantic boundaries; ordinary acquisition and SQL/storage save. */
test('name/city discovery retains native Korter/KN houses through capture, semantic save and material reading', {
  skip: process.env.SAQ_NATIVE_CATALOGUE_INTEGRATION !== '1', timeout: 120_000,
}, async t => {
  await withRiskE2e('catalogue', ['public-web-search'], async f => {
    const actor = { id: 'native-catalogue-fixture', role: 'admin' as const };
    const request = await f.createResearchRequest(actor, { name: 'Renesans', cityId: 'oskemen' });
    const snapshot = await f.research.loadResearchSnapshot(request.id);
    assert.ok(snapshot?.project);
    const project = snapshot.project;
    const target = { projectId: project.id, projectName: project.name, city: project.city };
    const urls = ['https://korter.kz/жк-renesans-усть-каменогорск', 'https://www.kn.kz/zhilye-kompleksy/ust-kamenogorsk/renesans'];
    const pages = await Promise.all(['korter_raw.html', 'kn_raw.html'].map(name => readFile(new URL(`../../../.omp/research/renesans-building-scope-6085/${name}`, import.meta.url), 'utf8')));
    const requests: string[] = [];
    const http: HttpClient = { async request(url, options) {
      requests.push(url);
      const parsed = new URL(url);
      let body: string;
      if (parsed.hostname === 'lite.duckduckgo.com') {
        const query = new URLSearchParams(String(options?.body ?? '')).get('q') ?? '';
        assert.match(query, /Renesans/u);
        assert.match(query, /Оскемен|Усть-Каменогорск/u);
        body = `<table>${urls.map(link => `<tr><td><a class="result-link" href="${link}">ЖК Renesans Усть-Каменогорск</a></td></tr><tr><td class="result-snippet">ЖК Renesans в Усть-Каменогорске</td></tr>`).join('')}</table>`;
      } else {
        const index = urls.findIndex(link => new URL(link).href === parsed.href);
        assert.notEqual(index, -1, `No unrecorded external request: ${url}`);
        body = pages[index]!;
      }
      return { access: { status: 'available', message: 'retained fixture', checkedAt: '2026-10-17T00:00:00Z', httpStatus: 200 },
        document: { url: parsed.href, requestedUrl: parsed.href, body: Buffer.from(body), contentType: 'text/html', fetchedAt: '2026-10-17T00:00:00Z', status: 200, headers: {} } };
    } };
    const captures: string[] = [];
    const context: ConnectorContext = { http, permissions: { automatedCollection: true, aiUse: true, publicDisplay: false },
      settings: { maxQueries: 1, maxLandingPages: 0, maxLinkedPages: 0 },
      extractMaterial: async input => {
        captures.push(input.capture.text);
        const review = capturedSubjectReview(input, [{ kind: 'project', name: 'Renesans' }]);
        // A source card selling apartments is still an informative catalogue, even if semantics calls it advertising.
        review.material.kind = 'advertisement';
        return review;
      } };
    // Quick native matching starts from retained bytes without a prior semantic review.
    const deferredContext = { ...context, extractMaterial: undefined };
    const discovered = await publicWebSearchAdapter.discover({ target, limit: 2 }, deferredContext);
    assert.equal(discovered.access.status, 'available');
    assert.equal(discovered.records.length, 2);
    const { processCollectedMaterial, materialRelevanceMatcher } = await import('../../../apps/collector/src/context.js');
    const { ingestSourceRecord } = await import('./ingest.js');
    const { recordResearchMaterial } = await import('./research-requests.js');
    const source = (await f.readState({ sourceIds: ['public-web-search'] })).sources[0]!;
    const { mutateState } = await import('./state.js');
    const { createJobInState } = await import('./queue.js');
    const sourceJob = await mutateState(state => {
      const root = state.jobs.find(job => job.id === request.id);
      assert.ok(root, 'The ordinary research request root must remain available');
      const job = createJobInState(state, { kind: 'discovery', key: `native-catalogue-source-${project.id}`,
        subject: { type: 'project', id: project.id }, regionId: project.cityId, sourceId: 'public-web-search',
        payload: { operation: 'research-source', researchRequestId: request.id } });
      const sourceJobIds = Array.isArray(root.payload.sourceJobIds) ? root.payload.sourceJobIds.filter((id): id is string => typeof id === 'string') : [];
      root.payload.sourceJobIds = [...new Set([...sourceJobIds, job.id])];
      return job;
    }, { scope: { jobIds: [request.id], projectIds: [project.id] } });
    t.mock.method(materialRelevanceMatcher, 'run', async (candidate: NormalizedSourceRecord) => {
      const sourcePassage = candidate.text.match(/.{0,60}Renesans.{0,100}Усть-Каменогорск.{0,60}/isu)?.[0]
        ?? candidate.text.match(/.{0,60}Усть-Каменогорск.{0,100}Renesans.{0,60}/isu)?.[0];
      assert.ok(sourcePassage, 'The retained KN capture must state the target name and city in source text');
      return { status: 'matched' as const, subject: { type: 'project' as const, id: project.id }, method: 'model' as const,
        evidence: [{ sourceUrl: candidate.url, locator: 'capture:project-name-and-city', quote: sourcePassage }],
        reasons: ['The retained publisher capture names this project and its city.'] };
    });
    const catalogues: NativeHousingCatalogue[] = [];
    const projectedProviders = new Set<string>();
    for (const record of discovered.records) {
      const fetched = await publicWebSearchAdapter.fetch(record, deferredContext);
      assert.ok(fetched.document);
      const normalized = await publicWebSearchAdapter.normalize(fetched, deferredContext);
      const native = normalized.metadata.nativeCatalogue as NativeHousingCatalogue;
      assert.ok(native);
      const projectAddressBeforeRecord = (await f.readState({ projectIds: [project.id] })).projects.find(item => item.id === project.id)!.address;
      if (native.provider === 'kn') {
        assert.equal(native.address, undefined, 'The KN catalogue has no root-project address');
        assert.ok(native.parts.some(part => part.address), 'KN addresses remain on source catalogue parts');
      }
      catalogues.push(native);
      assert.equal(normalized.kind, 'project');
      assert.equal(normalized.project, undefined, 'Native house facets must not overwrite the target project');
      assert.equal(normalized.geometries.length, 0, 'No automatic parent geometry from source-local houses');
      assert.equal(normalized.dates.some(date => date.kind === 'published_at' && /^(?:2023|2024|2025)(?:$|-07-01)/u.test(date.value)), false, 'House completion is not publication time');
      const persist = (value: NormalizedSourceRecord) => {
        if (native.provider === 'kn') {
          const match = value.identity;
          if (!match || match.status !== 'matched' || match.subject?.type !== 'project' || match.subject.id !== project.id) {
            throw new Error('KN catalogue fixture must match the exact target project');
          }
          value.identityChecks = { ...value.identityChecks, [`project:${project.id}`]: { ...match, method: 'model' } };
        }
        return ingestSourceRecord({ normalized: value, document: fetched.document, target });
      };
      if (native.provider === 'kn') {
        const association = await processCollectedMaterial({ source, context: deferredContext, normalized, document: fetched.document, target,
          deferSemantics: true, relevanceOnly: true, persist });
        assert.equal(association.associationOnly, true, 'The source-text identity phase precedes full semantic extraction');
        const initialState = await f.readState({ projectIds: [project.id], materialIds: [association.saved.materialId] });
        const initialProject = initialState.projects.find(item => item.id === project.id)!;
        const initialMaterial = initialState.materials.find(item => item.id === association.saved.materialId)!;
        const initialPartIds = native.parts.map(part =>
          `${project.id}-part-${createHash('sha256').update(`${native.provider}:${part.sourcePartId}`).digest('hex').slice(0, 16)}`);
        assert.equal(initialMaterial.links.some(link => link.confirmed && link.subject.type === 'project'
          && link.subject.id === project.id), true, 'Only the current, source-backed identity match links the initial acquisition');
        assert.equal(initialProject.parts.filter(part => initialPartIds.includes(part.id)).length, native.parts.length,
          'Native buildings project on initial ingest before semantic reading');
        if (!native.address) assert.equal(initialProject.address, projectAddressBeforeRecord,
          'Per-building addresses never become the canonical project address during initial ingest');
      }
      const result = await processCollectedMaterial({ source, context, normalized, document: fetched.document, target, persist });
      assert.ok(result.capture);
      const acquiredState = await f.readState({ projectIds: [project.id], materialIds: [result.saved.materialId] });
      const acquiredProject = acquiredState.projects.find(item => item.id === project.id)!;
      const acquiredMaterial = acquiredState.materials.find(item => item.id === result.saved.materialId)!;
      const checks = acquiredMaterial.metadata.identityChecks as Record<string, {
        status?: string; method?: string; subject?: { type?: string; id?: string } | null;
      }> | undefined;
      const match = checks?.[`project:${project.id}`];
      const projectMatched = match?.status === 'matched' && match.subject?.type === 'project' && match.subject.id === project.id
        && acquiredMaterial.links.some(link => link.confirmed && link.subject.type === 'project' && link.subject.id === project.id);
      if (native.provider === 'kn') {
        assert.equal(match?.status, 'matched');
        assert.equal(match?.method, 'model', 'The native KN card is accepted through a current model identity match');
        assert.equal(match?.subject?.type, 'project');
        assert.equal(match?.subject?.id, project.id);
        if (!native.address) assert.equal(acquiredProject.address, projectAddressBeforeRecord,
          'Per-building addresses never replace the project address on full reading');
      }
      const acquiredPartIds = native.parts.map(part =>
        `${project.id}-part-${createHash('sha256').update(`${native.provider}:${part.sourcePartId}`).digest('hex').slice(0, 16)}`);
      assert.equal(new Set(acquiredPartIds).size, native.parts.length, 'Each source building keeps a distinct part identity');
      if (projectMatched) {
        projectedProviders.add(native.provider);
        assert.equal(acquiredProject.parts.filter(part => acquiredPartIds.includes(part.id)).length, native.parts.length,
          'A currently identity-matched native catalogue projects its buildings during initial ingest');
        for (const [index, sourcePart] of native.parts.entries()) {
          const id = acquiredPartIds[index]!;
          const part = acquiredProject.parts.find(candidate => candidate.id === id)!;
          const status = sourcePart.status?.trim() ?? '';
          const expectedStage = /^(?:сдан(?:а|о|ы)?(?:\s+в эксплуатацию)?|построен(?:а|о|ы)?)$/iu.test(status)
            ? 'commissioned' : /^(?:строится|строящийся|строящаяся|строящееся|construction)$/iu.test(status) ? 'construction' : 'unknown';
          assert.equal(part.name, sourcePart.name ?? sourcePart.sourcePartId);
          assert.equal(part.stage, expectedStage, 'Source status remains scoped to its own building');
          assert.ok(acquiredMaterial.links.some(link => link.confirmed && link.subject.type === 'project'
            && link.subject.id === project.id && link.partIds.includes(id)), 'The source material link retains the claimed part scope');
        }
      } else {
        assert.equal(acquiredProject.parts.filter(part => acquiredPartIds.includes(part.id)).length, 0,
          'A retained native catalogue without an exact current project match cannot project buildings');
        assert.equal(acquiredMaterial.links.some(link => link.confirmed && link.subject.type === 'project' && link.subject.id === project.id), false,
          'Catalogue data does not create project identity');
      }
      assert.equal(acquiredProject.stage, project.stage, 'Catalogue completion never promotes the whole project');
      if (projectMatched) {
        assert.deepEqual(acquiredProject.participants, [], 'A developer name without a BIN is not a legal participation');
        assert.equal(acquiredProject.companyId, null, 'A developer brand without a BIN never creates or merges a legal entity');
        if (native.developers.length === 1) assert.equal(acquiredProject.companyName, native.developers[0]);
      }
      await recordResearchMaterial(request.id, sourceJob.id, result.saved);
      await recordResearchMaterial(request.id, sourceJob.id, result.saved);
      const state = await f.readState({ materialIds: [result.saved.materialId] });
      const material = state.materials.find(item => item.id === result.saved.materialId)!;
      assert.equal(material.kind, 'official_notice', 'Existing project→informational domain mapping remains unchanged');
      assert.equal(material.links.some(link => link.confirmed && link.subject.type === 'project' && link.subject.id === project.id), projectMatched,
        'Recording a research result never confers project identity');
      const version = material.versions.find(item => item.id === material.currentVersionId)!;
      assert.deepEqual(version.metadata?.nativeCatalogue, JSON.parse(JSON.stringify(native)), 'Native facets survive the JSON storage boundary');
      if (catalogues.length === 1) {
        const importedPartId = `${project.id}-part-${createHash('sha256').update(`${native.provider}:${native.parts[0]!.sourcePartId}`).digest('hex').slice(0, 16)}`;
        const refreshCatalogue = async (status: string): Promise<void> => {
          pages[0] = setKorterPartStatus(pages[0]!, native.parts[0]!.sourcePartId, status);
          const refreshedCapture = await publicWebSearchAdapter.fetch(record, context);
          assert.ok(refreshedCapture.document);
          const refreshedNormalized = await publicWebSearchAdapter.normalize(refreshedCapture, context);
          const refreshedResult = await processCollectedMaterial({ source, context, normalized: refreshedNormalized,
            document: refreshedCapture.document, target,
            persist: value => ingestSourceRecord({ normalized: value, document: refreshedCapture.document, target }) });
          assert.ok(refreshedResult.capture);
          await recordResearchMaterial(request.id, sourceJob.id, refreshedResult.saved);
        };
        await refreshCatalogue('Строится');
        if (projectedProviders.has(native.provider)) {
          let refreshed = (await f.readState({ projectIds: [project.id] })).projects[0]!;
          let importedPart = refreshed.parts.find(part => part.id === importedPartId);
          assert.ok(importedPart, 'The captured native building must retain its stable identity after construction refresh');
          assert.equal(importedPart.stage, 'construction');
          await refreshCatalogue('Сдан');
          refreshed = (await f.readState({ projectIds: [project.id] })).projects[0]!;
          importedPart = refreshed.parts.find(part => part.id === importedPartId);
          assert.ok(importedPart, 'The captured native building must retain its stable identity after commissioning refresh');
          assert.equal(importedPart.stage, 'commissioned');
        } else {
          assert.equal((await f.readState({ projectIds: [project.id] })).projects[0]!.parts.some(part => part.id === importedPartId), false,
            'Refreshing unmatched catalogue data does not create a project building');
          await refreshCatalogue('Сдан');
          assert.equal((await f.readState({ projectIds: [project.id] })).projects[0]!.parts.some(part => part.id === importedPartId), false,
            'A later source status update still cannot bypass identity matching');
        }
      }
      assert.deepEqual(await f.storage.get(version.storageKey!), fetched.document.body);
      const reading = await f.getMaterial(material.id, { includeReading: true, readingActor: actor });
      assert.equal(reading?.kind, 'official_notice', 'Read-layer semantic projection must preserve the saved informative catalogue');
      const archive = await f.readArchivedMaterialReview(version.metadata!.pageReview);
      assert.ok(archive.capture.images.length >= native.images.length);
      assert.ok(archive.capture.blocks.some(block => block.kind === 'structured_field' && archive.capture.text.slice(block.start, block.end).includes('Дом/часть источника')));
    }
    const korter = catalogues.find(card => card.provider === 'korter')!;
    const kn = catalogues.find(card => card.provider === 'kn')!;
    assert.deepEqual(korter.parts.map(part => [part.sourcePartId, part.address, part.completion]), [
      ['36804', 'ул. Утепова, 38а', { year: 2024, quarter: 3 }], ['36805', 'ул. Утепова, 38б', { year: 2024, quarter: 3 }],
    ]);
    assert.deepEqual(kn.parts.map(part => [part.sourcePartId, part.address, part.completion]), [
      ['building-3944', 'пр. Ильяса Есенберлина, 20', { year: 2023 }], ['building-27122', 'пр. Ильяса Есенберлина, 20/2', { year: 2025 }],
    ]);
    assert.equal(korter.images.length, 9);
    assert.ok(kn.images.length >= 5);
    assert.deepEqual(korter.developers, ['Elit Stroy Group']);
    assert.deepEqual(kn.developers, ['Elit Stroy Group']);
    assert.equal(kn.status, 'Построен');
    assert.equal(korter.parts[0]!.geometry?.type, 'Polygon');
    if (korter.parts[0]!.geometry?.type === 'Polygon') {
      const ring = korter.parts[0]!.geometry.coordinates[0]!;
      assert.deepEqual(ring[0], [82.60771103118194, 49.90523049356931]);
      assert.deepEqual(ring[0], ring[ring.length - 1]);
    }
    assert.deepEqual(kn.parts[0]!.geometry, { type: 'Point', coordinates: [82.606814031006, 49.905350913978] });
    const current = (await f.readState({ projectIds: [project.id] })).projects[0]!;
    const catalogueParts = catalogues.filter(catalogue => projectedProviders.has(catalogue.provider))
      .flatMap(catalogue => catalogue.parts.map(part => ({ catalogue, part })));
    assert.equal(current.parts.length, catalogueParts.length, 'Repeated recording keeps one stable project part per matched native building');
    assert.deepEqual(current.parts.map(part => part.id).sort(),
      catalogueParts.map(({ catalogue, part }) => `${project.id}-part-${createHash('sha256').update(`${catalogue.provider}:${part.sourcePartId}`).digest('hex').slice(0, 16)}`).sort(),
      'Each provider-native part keeps its own stable source identity');
    assert.equal(new Set(current.parts.map(part => part.id)).size, current.parts.length);
    assert.deepEqual(current.geometries, []);
    assert.deepEqual(current.deadlines, []);
    assert.ok(captures.every(text => !text.includes('window.INITIAL_STATE=')));
    for (const url of ['https://korter.kz/квартиры/123', 'https://www.kn.kz/obyavleniya/prodazha-kvartiry-123', 'https://www.kn.kz/zhilye-kompleksy/ust-kamenogorsk/another']) {
      assert.equal(isNativeHousingCatalogueCard(url, kn), false, 'A metadata flag cannot suppress actual sale or different-card material');
    }
    const partialState = JSON.parse(await readFile(new URL('../../../.omp/research/renesans-building-scope-6085/korter_initial_state.json', import.meta.url), 'utf8'));
    delete partialState.buildingLandingStore.houses.houses[0].endQuarter;
    const partial = extractNativeHousingCatalogue(`<script>window.INITIAL_STATE=${JSON.stringify(partialState)};</script>`, urls[0]!);
    assert.equal(partial?.parts[0]?.address, korter.parts[0]?.address);
    assert.deepEqual(partial?.parts[0]?.completion, { year: 2024 });
    assert.deepEqual(partial?.parts[0]?.geometry, korter.parts[0]?.geometry);
    assert.equal(partial?.images.length, 9, 'One absent facet must not drop the other native fields');
  });
});
