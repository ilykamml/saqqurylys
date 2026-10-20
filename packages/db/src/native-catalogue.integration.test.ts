import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { publicWebSearchAdapter } from '../../connectors/src/adapters/public-web.js';
import { extractNativeHousingCatalogue, isNativeHousingCatalogueCard, type NativeHousingCatalogue } from '../../connectors/src/adapters/project-page-facts.js';
import type { ConnectorContext, HttpClient } from '../../connectors/src/types.js';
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
}, async () => {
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
    let modelCalls = 0;
    const captures: string[] = [];
    const context: ConnectorContext = { http, permissions: { automatedCollection: true, aiUse: true, publicDisplay: false },
      settings: { maxQueries: 1, maxLandingPages: 0, maxLinkedPages: 0 },
      extractMaterial: async input => {
        modelCalls++;
        captures.push(input.capture.text);
        const review = capturedSubjectReview(input, [{ kind: 'project', name: 'Renesans' }]);
        // A source card selling apartments is still an informative catalogue, even if semantics calls it advertising.
        review.material.kind = 'advertisement';
        return review;
      } };
    const discovered = await publicWebSearchAdapter.discover({ target, limit: 2 }, context);
    assert.equal(discovered.access.status, 'available');
    assert.equal(discovered.records.length, 2);
    const { processCollectedMaterial } = await import('../../../apps/collector/src/context.js');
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
    const catalogues: NativeHousingCatalogue[] = [];
    for (const record of discovered.records) {
      const fetched = await publicWebSearchAdapter.fetch(record, context);
      assert.ok(fetched.document);
      const normalized = await publicWebSearchAdapter.normalize(fetched, context);
      const native = normalized.metadata.nativeCatalogue as NativeHousingCatalogue;
      assert.ok(native);
      catalogues.push(native);
      assert.equal(normalized.kind, 'project');
      assert.equal(normalized.project, undefined, 'Native house facets must not overwrite the target project');
      assert.equal(normalized.geometries.length, 0, 'No automatic parent geometry from source-local houses');
      assert.equal(normalized.dates.some(date => date.kind === 'published_at' && /^(?:2023|2024|2025)(?:$|-07-01)/u.test(date.value)), false, 'House completion is not publication time');
      const result = await processCollectedMaterial({ source, context, normalized, document: fetched.document, target,
        persist: value => ingestSourceRecord({ normalized: value, document: fetched.document, target }) });
      assert.ok(result.capture);
      await recordResearchMaterial(request.id, sourceJob.id, result.saved);
      await recordResearchMaterial(request.id, sourceJob.id, result.saved);
      const state = await f.readState({ materialIds: [result.saved.materialId] });
      const material = state.materials.find(item => item.id === result.saved.materialId)!;
      assert.equal(material.kind, 'official_notice', 'Existing project→informational domain mapping remains unchanged');
      assert.ok(material.links.some(link => link.confirmed && link.subject.id === project.id));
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
        let refreshed = (await f.readState({ projectIds: [project.id] })).projects[0]!;
        let importedPart = refreshed.parts.find(part => part.id === importedPartId);
        assert.ok(importedPart, 'The captured native building must retain its stable identity after construction refresh');
        assert.equal(importedPart.stage, 'construction');
        await refreshCatalogue('Сдан');
        refreshed = (await f.readState({ projectIds: [project.id] })).projects[0]!;
        importedPart = refreshed.parts.find(part => part.id === importedPartId);
        assert.ok(importedPart, 'The captured native building must retain its stable identity after commissioning refresh');
        assert.equal(importedPart.stage, 'commissioned');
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
    const catalogueParts = catalogues.flatMap(catalogue => catalogue.parts.map(part => ({ catalogue, part })));
    assert.equal(current.parts.length, catalogueParts.length, 'Repeated recording keeps one stable project part per native building');
    assert.deepEqual(current.parts.map(part => part.name).sort(),
      catalogueParts.map(({ part }) => part.address ?? part.name).sort());
    assert.equal(new Set(current.parts.map(part => part.id)).size, current.parts.length);
    assert.deepEqual(current.geometries, []);
    assert.deepEqual(current.deadlines, []);
    assert.equal(modelCalls, 4, 'Each ordinary publisher capture receives one fake detailed review, never a real model');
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
