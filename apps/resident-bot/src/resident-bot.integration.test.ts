import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { once } from 'node:events';
import { createDemoData } from '../../../packages/domain/src/demo.js';
import type { Project } from '../../../packages/domain/src/index.js';
import type { Update } from 'grammy/types';
import test from 'node:test';
import { withRiskE2e, recordMaterialReading } from '../../../packages/db/src/test-support/risk-e2e-fixture.js';
import { recordedResult } from '../../../packages/db/src/test-support/recovery-fixture.js';
import type { AnalysisRunner } from '../../../packages/analysis-contracts/src/types.js';

const fixtureToken = 'fixture-resident-token';
const relatedUrl = 'https://example.org/resident-fixture.txt';
const relatedUrlDocument = Buffer.from('ЖК «Солнечный квартал» в Оскемене, ул. Абая, 10. Житель сообщает о протечке кровли.');
const relatedFile = Buffer.from('ЖК «Солнечный квартал» в Оскемене, ул. Абая, 10. Житель сообщает о неполадке лифта.');
const unrelatedFile = Buffer.from('Чек за смартфон. Сведения о жилом комплексе отсутствуют. Покупка оформлена в магазине электроники; гарантия действует один год, стоимость указана в чеке.');

test('resident Telegram flow stores grouped private materials and edits the same receipt after ordinary processing', {
  skip: process.env.SAQ_RESIDENT_BOT_INTEGRATION !== '1', timeout: 180_000,
}, async t => {
  await withRiskE2e('resident', ['document-import'], async fixture => {
    const project: Project = { ...structuredClone(createDemoData().projects[0]!), id: 'resident-fixture-project',
      name: 'Солнечный квартал', city: 'Оскемен', cityId: 'oskemen', regionId: 'oskemen', address: 'ул. Абая, 10', companyId: null,
      materialIds: [], dataset: 'production', synthetic: false, identityStatus: 'confirmed', redirectedTo: null,
      geometries: [], parts: [], timeline: [], participants: [], bases: [], deadlines: [], sourceUrls: [],
      stage: 'unknown', report: { status: 'missing', report: null, history: [], lastError: null } };
    await fixture.mutateState(state => { state.projects.push(project); }, { forceDatabase: true });

    const outgoing = new Map<number, Record<string, unknown>>();
    const edits: { chatId: string | number; messageId: number; text: string }[] = [];
    let nextMessageId = 0;
    const readBody = (request: IncomingMessage): Promise<string> => {
      const chunks: Buffer[] = [];
      const { promise, resolve, reject } = Promise.withResolvers<string>();
      request.on('data', chunk => chunks.push(Buffer.from(chunk)));
      request.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
      request.on('error', reject);
      return promise;
    };
    const sendJson = (response: ServerResponse, result: unknown, status = 200): void => {
      response.writeHead(status, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ ok: status < 400, result, ...(status >= 400 ? { description: 'fixture request rejected' } : {}) }));
    };
    const server = createServer((request, response) => {
      void (async () => {
        const path = new URL(request.url ?? '/', 'http://127.0.0.1').pathname;
        if (request.method === 'GET' && path.endsWith('/related.txt')) {
          response.writeHead(200, { 'content-type': 'text/plain', 'content-length': relatedFile.length }); response.end(relatedFile); return;
        }
        if (request.method === 'GET' && path.endsWith('/unrelated.txt')) {
          response.writeHead(200, { 'content-type': 'text/plain', 'content-length': unrelatedFile.length }); response.end(unrelatedFile); return;
        }
        const method = path.split('/').at(-1);
        const input = JSON.parse(await readBody(request)) as Record<string, unknown>;
        if (method === 'getMe') { sendJson(response, { id: 17, is_bot: true, first_name: 'Fixture bot', username: 'fixture_resident_bot' }); return; }
        if (method === 'answerCallbackQuery') { sendJson(response, true); return; }
        if (method === 'getFile') {
          const fileId = input.file_id;
          if (fileId === 'related-file') sendJson(response, { file_id: fileId, file_unique_id: 'related-file-unique', file_size: relatedFile.length, file_path: 'related.txt' });
          else if (fileId === 'unrelated-file') sendJson(response, { file_id: fileId, file_unique_id: 'unrelated-file-unique', file_size: unrelatedFile.length, file_path: 'unrelated.txt' });
          else sendJson(response, null, 404);
          return;
        }
        if (method === 'sendMessage') {
          const message = { message_id: ++nextMessageId, date: Math.floor(Date.now() / 1000),
            chat: { id: Number(input.chat_id), type: 'private', first_name: 'Resident' },
            from: { id: 17, is_bot: true, first_name: 'Fixture bot' }, text: input.text,
            ...(input.reply_markup ? { reply_markup: input.reply_markup } : {}) };
          outgoing.set(message.message_id, message); sendJson(response, message); return;
        }
        if (method === 'editMessageText') {
          const messageId = Number(input.message_id);
          const message = outgoing.get(messageId);
          if (!message) { sendJson(response, null, 404); return; }
          message.text = input.text; message.reply_markup = input.reply_markup;
          edits.push({ chatId: input.chat_id as string | number, messageId, text: String(input.text) });
          sendJson(response, message); return;
        }
        sendJson(response, null, 404);
      })().catch(error => {
        if (!response.headersSent) response.writeHead(500, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ ok: false, description: error instanceof Error ? error.message : 'fixture error' }));
      });
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    try {
      const { createResidentBot } = await import('./bot.js');
      const { listResidentItems, listResidentProcessing } = await import('../../../packages/db/src/index.js');
      const { SafeHttpClient } = await import('../../../packages/connectors/src/http.js');
      const { materialRelevanceMatcher } = await import('../../collector/src/context.js');
      const { findResidentCity } = await import('./submission-pipeline.js');
      const [ruCity, kkCity] = await Promise.all([findResidentCity('Усть-Каменогорск'), findResidentCity('Өскемен')]);
      assert.ok(ruCity && kkCity);
      assert.equal(ruCity.id, kkCity.id, 'Russian and Kazakh city aliases select the same city');
      await recordMaterialReading(t, [{ kind: 'project', name: project.name }]);
      // Telegram uses a real local Bot API transport; source, relevance, and analysis inputs are controlled fixtures.
      const controlledFetch = t.mock.method(SafeHttpClient.prototype, 'request', async (url: string) => {
        assert.equal(url, relatedUrl, 'collector worker requests the submitted URL through SafeHttpClient');
        return { access: { status: 'available', message: 'Controlled resident URL fixture', checkedAt: new Date().toISOString(), httpStatus: 200 },
          document: { body: relatedUrlDocument, url, requestedUrl: url, contentType: 'text/plain', fetchedAt: new Date().toISOString(),
            status: 200, headers: { 'content-type': 'text/plain' } } };
      });
      const relevanceFixture = t.mock.method(materialRelevanceMatcher, 'run', async (candidate: Parameters<typeof materialRelevanceMatcher.run>[0]) => candidate.text.toLocaleLowerCase('ru').includes(project.name.toLocaleLowerCase('ru'))
        ? { status: 'matched' as const, subject: { type: 'project' as const, id: project.id }, method: 'model' as const,
          evidence: [{ sourceUrl: candidate.url, locator: 'fixture:resident-assertion', quote: candidate.text }], reasons: ['Recorded target-specific fixture match'] }
        : { status: 'unrelated' as const, subject: null, method: 'model' as const,
          evidence: [{ sourceUrl: candidate.url, locator: 'fixture:unrelated-material', quote: candidate.text }],
          reasons: ['Recorded unrelated fixture material'] });
      const runtime = createResidentBot({ token: fixtureToken, apiRoot: `http://127.0.0.1:${address.port}`, automaticProcessing: false });
      await runtime.bot.init();
      let updateId = 100;
      const userId = 5001;
      const sendMessageUpdate = async (messageId: number, text: string, extra: Record<string, unknown> = {}) => runtime.bot.handleUpdate({
        update_id: updateId++, message: { message_id: messageId, date: Math.floor(Date.now() / 1000),
          chat: { id: userId, type: 'private', first_name: 'Private sender' },
          from: { id: userId, is_bot: false, first_name: 'Private sender', username: 'never-store-this' }, text, ...extra },
      } as unknown as Update);
      await sendMessageUpdate(1, '/start', { entities: [{ offset: 0, length: 6, type: 'bot_command' }] });
      await sendMessageUpdate(2, 'ускаман');
      const projectPage = outgoing.get(2);
      assert.ok(projectPage, 'city alias produced an inline project page');
      await runtime.bot.handleUpdate({ update_id: updateId++, callback_query: { id: 'pick-project',
        from: { id: userId, is_bot: false, first_name: 'Private sender' }, message: projectPage,
        chat_instance: 'fixture', data: 'res:pick:0' } } as unknown as Update);
      await sendMessageUpdate(3, `Сообщаю как житель: ЖК «${project.name}» в Оскемене, по адресу ${project.address} нужна проверка лифта.`);
      await sendMessageUpdate(4, '', { document: { file_id: 'related-file', file_unique_id: 'related-file-unique',
        file_name: 'resident-report.txt', mime_type: 'text/plain', file_size: relatedFile.length } });
      await sendMessageUpdate(5, '', { document: { file_id: 'unrelated-file', file_unique_id: 'unrelated-file-unique',
        file_name: 'other-note.txt', mime_type: 'text/plain', file_size: unrelatedFile.length } });
      await sendMessageUpdate(6, relatedUrl);
      const composer = outgoing.get(2)!;
      await runtime.bot.handleUpdate({ update_id: updateId++, callback_query: { id: 'send-submission',
        from: { id: userId, is_bot: false, first_name: 'Private sender' }, message: composer,
        chat_instance: 'fixture', data: 'res:send' } } as unknown as Update);

      const [submission] = await listResidentProcessing();
      assert.ok(submission, 'explicit send persisted one resident submission');
      assert.equal(submission.receiptMessageId, 2, 'the composer message is the durable receipt');
      assert.ok(edits.some(edit => edit.messageId === 2 && edit.text.includes('отправлена в обработку')),
        'submission initially edits the same composer message to a processing receipt');
      const submittedItems = await listResidentItems(submission.id);
      assert.equal(submittedItems.length, 4, 'appeal text, each document, and URL remain separate material items');
      assert.ok(submittedItems.some(item => item.kind === 'url'));
      assert.equal(submittedItems.filter(item => item.kind === 'appeal').length, 1);
      assert.equal(submittedItems.filter(item => item.kind === 'document').length, 2);
      assert.equal(new Set(submittedItems.map(item => item.submissionId)).size, 1);

      await runtime.pipeline.processPending();
      const processedItems = await listResidentItems(submission.id);
      const materialIds = processedItems.map(item => item.materialId).filter((id): id is string => Boolean(id));
      assert.equal(materialIds.length, 4, JSON.stringify(processedItems.map(item => ({ status: item.status, materialId: item.materialId }))));
      let state = await fixture.readState({ materialIds, pendingJobs: true });
      let materials = state.materials.filter(material => material.metadata.residentSubmissionId === submission.id);
      assert.equal(materials.length, 4, 'each submission item is saved as a separate material');
      assert.equal(new Set(materials.map(material => material.id)).size, 4);
      assert.ok(materials.some(material => material.kind === 'observation' && material.metadata.residentAssertion === 'submitter_reported_unverified'),
        'resident-authored text is retained as an unverified observation');
      const urlMaterial = materials.find(material => material.url === relatedUrl);
      assert.ok(urlMaterial, 'the URL is persisted as its own restricted material');
      const urlFetchJob = state.jobs.find(job => job.kind === 'fetch' && job.subject?.type === 'material'
        && job.subject.id === urlMaterial.id && ['queued', 'waiting'].includes(job.status));
      assert.ok(urlFetchJob, 'the URL follows the ordinary document-import fetch job');
      await fixture.runCollectionJob(urlFetchJob.id);
      await runtime.pipeline.processPending();
      state = await fixture.readState({ materialIds, pendingJobs: true });
      materials = state.materials.filter(material => material.metadata.residentSubmissionId === submission.id);
      assert.equal(new Set(materials.map(material => material.id)).size, 4);

      const semanticJobs = state.jobs.filter(job => job.kind === 'extract' && job.payload.purpose === 'material_semantics'
        && materials.some(material => job.subject?.type === 'material' && job.subject.id === material.id)
        && ['queued', 'waiting'].includes(job.status));
      assert.equal(semanticJobs.length, 4, JSON.stringify({
        items: processedItems.map(item => ({ id: item.id, kind: item.kind, status: item.status,
          materialId: item.materialId, relevanceJobId: item.relevanceJobId, semanticJobId: item.semanticJobId, resultCode: item.resultCode })),
        jobs: state.jobs.filter(job => job.subject?.type === 'material' && materials.some(material => material.id === job.subject!.id))
          .map(job => ({ id: job.id, kind: job.kind, status: job.status, stage: job.stage, materialId: job.subject!.id,
            purpose: job.payload.purpose ?? null, submissionItemId: job.payload.residentSubmissionItemId ?? null,
            inputVersionIds: job.inputVersionIds, error: job.error ?? null })),
      }));
      for (const job of semanticJobs) {
        await fixture.runCollectionJob(job.id);
        const next = (await fixture.readState({ jobIds: [job.id] })).jobs.find(value => value.id === job.id);
        if (next?.status === 'queued' && next.payload.materialRelevanceChecked === true) await fixture.runCollectionJob(job.id);
      }
      assert.equal(relevanceFixture.mock.callCount(), 4, 'every resident item, including native-looking text, passes quick relevance');
      assert.equal(controlledFetch.mock.callCount(), 1, 'the only source fetch is the controlled URL fixture');
      state = await fixture.readState({ materialIds: materials.map(material => material.id), pendingJobs: true });
      const analysisJobs = state.jobs.filter(job => job.kind === 'analysis' && job.subject?.type === 'material'
        && materials.some(material => material.id === job.subject!.id) && ['queued', 'waiting'].includes(job.status));
      assert.equal(analysisJobs.length, 3, JSON.stringify({ jobs: state.jobs.map(job => ({ kind: job.kind, status: job.status, stage: job.stage, materialId: job.subject?.type === 'material' ? job.subject.id : null, purpose: job.payload.purpose })), materials: state.materials.map(material => ({ id: material.id, relevance: material.metadata.materialRelevance, reportStatus: material.report.status })) }));
      const runner: AnalysisRunner = { id: 'resident-recorded-fixture', version: 'resident-recorded-fixture-1',
        async run(_request, prepared) {
          const fragment = prepared.context.evidence.find(value => value.text.trim().length > 0 && value.text.length <= 1_000);
          if (!fragment) throw new Error(`No short source evidence fragment: ${JSON.stringify(prepared.context.evidence.map(value => value.text.length))}`);
          return recordedResult({ ...prepared, context: { ...prepared.context, evidence: [fragment] } }, 'resident-recorded-fixture');
        } };
      for (const job of analysisJobs) await fixture.publish(job.subject!, runner, job.inputVersionIds, job.id);
      await runtime.pipeline.processPending();

      const finalItems = await listResidentItems(submission.id);
      const finalState = await fixture.readState({ materialIds: materials.map(material => material.id), pendingJobs: true });
      assert.deepEqual(finalItems.map(item => item.status).sort(), ['accepted', 'accepted', 'accepted', 'unrelated'], JSON.stringify({
        items: finalItems.map(item => ({ id: item.id, status: item.status, resultCode: item.resultCode, materialId: item.materialId,
          relevanceJobId: item.relevanceJobId, semanticJobId: item.semanticJobId, reportId: item.reportId })),
        materials: finalState.materials.map(material => ({ id: material.id, kind: material.kind, metadata: {
          relevance: material.metadata.residentRelevance ?? material.metadata.materialRelevance,
          targetProjectId: material.metadata.residentTargetProjectId }, links: material.links,
          report: { status: material.report.status, id: material.report.report?.id,
            inputVersionIds: material.report.report?.inputVersionIds },
          currentSourceVersionId: material.versions.find(version => version.id === material.currentVersionId)?.sourceVersionId })),
        jobs: finalState.jobs.filter(job => job.subject?.type === 'material' && materials.some(material => material.id === job.subject!.id))
          .map(job => ({ id: job.id, kind: job.kind, status: job.status, stage: job.stage, payload: {
            residentSubmissionItemId: job.payload.residentSubmissionItemId, purpose: job.payload.purpose,
            materialRelevanceChecked: job.payload.materialRelevanceChecked }, inputVersionIds: job.inputVersionIds })),
      }));
      const appeal = finalState.materials.find(material => material.kind === 'observation')!;
      assert.ok(appeal.links.some(link => link.subject.type === 'project' && link.subject.id === project.id && !link.confirmed),
        'positive relevance links only the selected project without claiming verified allegations');
      const unrelated = finalState.materials.find(material => material.title.includes('Документ к заявке') && !material.links.some(link => link.subject.type === 'project'));
      assert.ok(unrelated, 'unrelated material remains unattached to the selected project');
      const finalEdit = edits.filter(edit => edit.messageId === submission.receiptMessageId).at(-1);
      assert.match(finalEdit?.text ?? '', /Принято материалов: 3/u);
      assert.match(finalEdit?.text ?? '', /Не относятся к выбранному ЖК: 1/u);
      assert.match(finalEdit?.text ?? '', /Отклонено: 0/u);
      assert.match(finalEdit?.text ?? '', /Обработано частично: 0/u);
      assert.equal(finalItems.find(item => item.status === 'accepted')?.reportId != null, true);
    } finally {
      server.close();
      await once(server, 'close');
    }
  });
});
