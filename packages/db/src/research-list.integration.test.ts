import assert from 'node:assert/strict';
import test from 'node:test';
import { withRiskE2e } from './test-support/risk-e2e-fixture.js';

const actor = { id: 'research-list-fixture', role: 'admin' as const };

test('batched research listing preserves each root summary and overlapping job lineage', async () => {
  await withRiskE2e('researchlist', ['public-web-search', 'gov-publications'], async fixture => {
    const { createJobInState } = await import('./queue.js');
    await fixture.mutateState(state => {
      const astana = state.regions.find(region => region.id === 'astana');
      assert.ok(astana);
      astana.discoveryEnabled = true;
      astana.schedulesEnabled = true;
    }, { forceDatabase: true });
    const requests = [
      await fixture.createResearchRequest(actor, { name: 'Fixture A', cityId: 'oskemen' }),
      await fixture.createResearchRequest(actor, { name: 'Fixture B', cityId: 'oskemen' }),
      await fixture.createResearchRequest(actor, { name: 'Fixture C', cityId: 'astana' }),
    ];
    let sharedJobId = '';
    await fixture.mutateState(state => {
      const roots = requests.map(request => state.jobs.find(job => job.id === request.id));
      assert.ok(roots.every(Boolean));
      const [rootA, rootB] = roots as NonNullable<(typeof roots)[number]>[];
      const shared = createJobInState(state, {
        kind: 'discovery', key: `research-list-shared-${rootA.id}`, subject: rootA.subject,
        regionId: rootA.regionId, sourceId: 'public-web-search',
        payload: { operation: 'research-source', researchRequestId: rootA.id, researchRequestIds: [rootA.id, rootB.id] },
      });
      shared.status = 'completed';
      shared.result = { access: { status: 'available' }, materials: [] };
      sharedJobId = shared.id;
      for (const [root, sourceId] of [[rootA, 'gov-publications'], [rootB, 'gov-publications']] as const) {
        const child = createJobInState(state, {
          kind: 'discovery', key: `research-list-${root.id}-${sourceId}`, subject: root.subject,
          regionId: root.regionId, sourceId,
          payload: { operation: 'research-source', researchRequestId: root.id },
        });
        child.status = root === rootA ? 'failed' : 'queued';
        root.payload.sourceJobIds = [shared.id, child.id];
        root.result = { ...(root.result as object), status: root === rootA ? 'partial' : 'collecting' };
      }
    }, { forceDatabase: true });

    const listed = await fixture.research.listResearchRequests();
    assert.equal(listed.length, requests.length);
    const byId = new Map(listed.map(summary => [summary.id, summary]));
    for (const request of requests) {
      const detail = await fixture.readResearchRequest(request.id);
      assert.ok(detail);
      const { materials: _materials, ...expectedSummary } = detail;
      assert.deepEqual(byId.get(request.id), expectedSummary);
    }
    assert.deepEqual(byId.get(requests[0]!.id)?.sources.map(source => source.id).sort(), ['gov-publications', 'public-web-search']);
    assert.deepEqual(byId.get(requests[1]!.id)?.sources.map(source => source.id).sort(), ['gov-publications', 'public-web-search']);
    assert.deepEqual(byId.get(requests[2]!.id)?.sources, []);
    assert.equal(byId.get(requests[0]!.id)?.sources.find(source => source.id === 'public-web-search')?.status, 'no_results');
    assert.equal(byId.get(requests[1]!.id)?.sources.find(source => source.id === 'public-web-search')?.status, 'no_results');
    assert.notEqual(requests[0]!.id, sharedJobId);
  });
});
