import type { DurableJob } from '../../../packages/domain/src/index.js';
import { readJob } from '../../../packages/db/src/reads.js';
import { mutateState, readState } from '../../../packages/db/src/state.js';
import { loadResearchSnapshot } from '../../../packages/db/src/research-requests.js';
import { storage } from '../../../packages/db/src/storage.js';
import { createMicroServiceStore } from './micro-service-store.js';
import { runMicroSearchHub, type HubResult } from './micro-search-hub.js';
import { runMicroAnalysis, type MicroAnalysisState } from './micro-analysis.js';

const SOURCE_ADAPTERS: Record<string, true> = { 'krisha-projects': true, 'homeportal-search': true, 'khc-guarantee-register': true, 'public-web-search': true, 'google-news': true, 'google-ads': true, 'meta-ads': true, 'developer-page': true };

class HubUpdates implements AsyncIterable<HubResult> {
  private values: HubResult[] = [];
  private waiters: ((value: IteratorResult<HubResult>) => void)[] = [];
  private ended = false;
  push(value: HubResult): void {
    const waiter = this.waiters.shift();
    if (waiter) waiter({ done: false, value }); else this.values.push(value);
  }
  close(): void {
    this.ended = true;
    for (const waiter of this.waiters.splice(0)) waiter({ done: true, value: undefined });
  }
  [Symbol.asyncIterator](): AsyncIterator<HubResult> {
    return { next: () => {
      const value = this.values.shift();
      if (value) return Promise.resolve({ done: false, value });
      if (this.ended) return Promise.resolve({ done: true, value: undefined });
      const pending = Promise.withResolvers<IteratorResult<HubResult>>();
      this.waiters.push(pending.resolve);
      return pending.promise;
    } };
  }
}

export async function runMicroService(job: DurableJob, parentSignal?: AbortSignal): Promise<unknown> {
  if (job.cancelRequested || job.status === 'cancelled') return { cancelled: true };
  const request = job.payload.request as { name?: unknown; cityId?: unknown };
  if (typeof request?.name !== 'string' || typeof request.cityId !== 'string') throw new Error('Запрос исследования поврежден');
  const snapshot = await readState({ sourceIds: [], regionIds: [request.cityId] });
  const region = snapshot.regions.find(item => item.id === request.cityId);
  if (!region) throw new Error('Регион исследования не найден');
  const legacySnapshot = await loadResearchSnapshot(job.id);
  const legacyChildren = (legacySnapshot?.jobs ?? []).filter(child => child.payload.researchRequestId === job.id
    && child.payload.operation === 'research-source' && ['queued', 'running', 'waiting'].includes(child.status));
  if (legacyChildren.length) await mutateState(state => {
    for (const child of state.jobs) if (legacyChildren.some(legacy => legacy.id === child.id)) {
      child.cancelRequested = true;
      if (child.status !== 'running') child.status = 'cancelled';
    }
  }, { scope: { jobIds: [job.id, ...legacyChildren.map(child => child.id)] } });
  const supported = snapshot.sources.filter(source => SOURCE_ADAPTERS[source.adapterId] === true && source.enabled && source.discoveryEnabled && source.config.searchable !== false);
  const origins = new Set<string>();
  const sources = supported.filter(source => {
    const origin = String(source.config.sharedOrigin ?? source.id);
    if (origins.has(origin)) return false;
    origins.add(origin);
    return true;
  });
  const store = createMicroServiceStore({ requestId: job.id, storage, region, sources });
  const updateRequest = async (phase: 'collecting' | 'analysing', terminal?: 'completed' | 'partial' | 'cancelled' | 'failed') => {
    const finishedAt = terminal ? new Date().toISOString() : null;
    await mutateState(state => {
      const root = state.jobs.find(candidate => candidate.id === job.id);
      if (!root) return;
      const previous = root.result && typeof root.result === 'object' ? root.result as Record<string, unknown> : {};
      const materialIds = Array.isArray(previous.materialIds) ? previous.materialIds.filter((id): id is string => typeof id === 'string') : [];
      const firstResultAt = typeof previous.firstResultAt === 'string' ? previous.firstResultAt : materialIds.length ? new Date().toISOString() : null;
      root.result = { ...previous, status: terminal ?? phase, firstResultAt, finishedAt, planned: true, expanded: true, materialIds,
        hub: hub ? { state: hub.state, checkpointAt: hub.checkpointAt, materialCount: hub.materials.length, attemptCount: hub.attempts.length, pendingCount: hub.pending.length } : null,
        analysis: analysis ? { status: analysis.status, revision: analysis.revision, materialCount: analysis.materials.length, pendingCount: analysis.pending.length } : null };
      if (terminal) {
        const outcome = root.cancelRequested ? 'cancelled' : terminal;
        root.status = outcome === 'partial' ? 'completed' : outcome;
        root.stage = outcome === 'completed' || outcome === 'partial' ? 'collection_complete' : outcome;
        root.finishedAt = finishedAt;
        root.error = outcome === 'failed' ? 'Микросервис исследования завершился с ошибкой' : null;
      } else if (!root.cancelRequested && root.status !== 'cancelled') {
        root.status = 'running';
        root.stage = phase === 'collecting' ? 'micro-acquisition' : 'micro-analysis';
      }
    }, { scope: { jobIds: [job.id], projectIds: [String(job.payload.projectId)] } });
  };
  const controller = new AbortController();
  const abort = () => controller.abort(parentSignal?.reason ?? new Error('Collector stopping'));
  if (parentSignal?.aborted) abort();
  else parentSignal?.addEventListener('abort', abort, { once: true });
  const updates = new HubUpdates();
  const failure: { failed: boolean; error?: unknown } = { failed: false };
  const persistUpdate = async (operation: () => Promise<void>): Promise<void> => {
    if (failure.failed) throw failure.error;
    try { await operation(); }
    catch (error) {
      if (!failure.failed) { failure.failed = true; failure.error = error; }
      controller.abort(failure.error);
      updates.close();
      throw failure.error;
    }
  };
  const runId = job.id;
  const startedAt = new Date().toISOString();
  // Acquisition has its own bounded work window. Analysis is not killed by a global run timer.
  const acquisitionCutoffAt = new Date(Date.now() + 8 * 60_000).toISOString();
  const endToEndDeadlineAt = '9999-12-31T23:59:59.999Z';
  let hub: HubResult | undefined;
  let analysis: MicroAnalysisState | undefined;
  let cancellationPoll: NodeJS.Timeout | undefined;
  const sourceNames = new Map(sources.map(source => [source.id, { name: source.name, author: null as string | null }]));
  await updateRequest('collecting');
  const hubTask = runMicroSearchHub({ name: request.name, city: region.name, region, sources, storage, signal: controller.signal, runId, startedAt,
    acquisitionCutoffAt, endToEndDeadlineAt }, result => persistUpdate(async () => {
    hub = result;
    await store.onHub(result);
    updates.push(result);
    await updateRequest('collecting');
  })).finally(() => updates.close());
  const analysisTask = runMicroAnalysis({ name: request.name, city: region.name, runId, storage, signal: controller.signal, updates, sources: sourceNames,
    onState: state => persistUpdate(async () => { analysis = state; await store.onAnalysis(state); await updateRequest('analysing'); }),
    onImageCandidates: (material, capture, normalized) => persistUpdate(() => store.onImages(material, capture, normalized)) });
  cancellationPoll = setInterval(() => {
    void readJob(job.id).then(current => {
      if (!current || current.cancelRequested || current.status === 'cancelled') controller.abort(new Error('Исследование остановлено оператором'));
    }).catch(() => undefined);
  }, 1000);
  cancellationPoll.unref();
  try {
    const [hubResult, analysisResult] = await Promise.all([hubTask, analysisTask]);
    hub = hubResult;
    analysis = analysisResult;
    if (failure.failed) throw failure.error;
    if (hubResult.state === 'storage_error') throw new Error(hubResult.limitations.at(-1) ?? 'Micro search checkpoint failed');
    const current = await readJob(job.id);
    if (parentSignal?.aborted && !current?.cancelRequested && current?.status !== 'cancelled') throw parentSignal.reason ?? new Error('Collector stopping');
    const stopped = current?.cancelRequested === true || current?.status === 'cancelled';
    const status = stopped ? 'cancelled' : hubResult.state === 'complete' && analysisResult.status === 'complete' ? 'complete' : 'partial';
    const terminal = status === 'complete' ? 'completed' : status;
    await store.finish(status);
    await updateRequest('collecting', terminal);
    return { researchRequestId: job.id, hubState: hubResult.state, analysisStatus: analysisResult.status, status: terminal };
  } catch (error) {
    const cause = failure.failed ? failure.error : error;
    controller.abort(cause);
    updates.close();
    await Promise.allSettled([hubTask, analysisTask]);
    const current = await readJob(job.id);
    if (parentSignal?.aborted && !current?.cancelRequested && current?.status !== 'cancelled') throw cause;
    const status = current?.cancelRequested || current?.status === 'cancelled' ? 'cancelled' : 'failed';
    await updateRequest('collecting', status);
    try { await store.finish('storage_error'); }
    catch (archiveError) { throw new AggregateError([cause, archiveError], 'Micro service failed; terminal checkpoint also failed', { cause }); }
    if (status === 'cancelled') return { cancelled: true };
    throw cause;
  } finally {
    clearInterval(cancellationPoll);
    parentSignal?.removeEventListener('abort', abort);
    void hub;
    void analysis;
  }
}
