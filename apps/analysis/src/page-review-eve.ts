import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, writeFile, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { Client, type ClientSession } from 'eve/client';
import { checkAnalysisReadiness, getAnalysisConfiguration } from './config.js';
import { buildPageReviewBatches, canReusePageReview, mergePageReviewBatches, pageReviewCacheKey, pageReviewFailureReason, pageReviewPrompt, PAGE_REVIEW_INSTRUCTION_FINGERPRINT, PAGE_REVIEW_MODEL, PAGE_REVIEW_VERSION, pageReviewModelSchema, unavailablePageReview, validateMaterialCapture, validateModelPageReview, validateStoredPageReview, type PageReviewInput, type PageReviewResult, type PageReviewScope, type PageReviewSemanticResult } from './page-review-contracts.js';
import { storeSnapshot } from './snapshot.js';

/** One ordinary capture is one tool-free parse; batches share one configured budget/deadline. */
export async function runEvePageReview(input: PageReviewInput): Promise<PageReviewResult> {
  const startedAt = Date.now();
  const usage: PageReviewResult['usage'] = { inputTokens: 0, outputTokens: 0, costUsd: 0, durationMs: 0, toolCalls: 0, accounting: 'provider' };
  const batches: { scope: PageReviewScope; result: PageReviewSemanticResult }[] = [];
  let modelObserved: string | null = null;
  let failureReason: string | undefined;
  let session: ClientSession | undefined;
  let completed = false;
  let failedStreamUpperBound: Pick<PageReviewResult['usage'], 'inputTokens' | 'outputTokens' | 'costUsd'> | undefined;
  let phase = 'capture_validation';
  let activeBatch: number | null = null;
  try {
    input.signal?.throwIfAborted();
    // Own the immutable input even when the caller later mutates its capture object.
    input = { capture: validateMaterialCapture(input.capture), signal: input.signal };
    const key = pageReviewCacheKey(input);
    phase = 'configuration';
    const config = await getAnalysisConfiguration();
    const directory = join(config.storageDir, 'page-reviews');
    const file = join(directory, `${key}.json`);
    try {
      const cached = validateStoredPageReview(input, JSON.parse(await readFile(file, 'utf8')));
      if (canReusePageReview(cached)) return cached;
    } catch { /* Missing, obsolete or invalid entries are reparsed, never trusted. */ }
    phase = 'readiness';
    const ready = await checkAnalysisReadiness(PAGE_REVIEW_MODEL);
    if (ready.status !== 'ready') return unavailablePageReview(input, ready.message);
    const expiresAt = startedAt + config.limits.maxDurationMs;
    const remainingMs = expiresAt - Date.now();
    if (remainingMs <= 0) return unavailablePageReview(input, 'Configured material parsing duration was exhausted during readiness checks.');
    const signal = AbortSignal.any([...(input.signal ? [input.signal] : []), AbortSignal.timeout(remainingMs)]);
    phase = 'batch_planning';
    const scopes = buildPageReviewBatches(input.capture, config.limits.maxMaterialCharacters);
    for (const [batchIndex, scope] of scopes.entries()) {
      activeBatch = batchIndex;
      phase = 'batch_planning';
      const prompt = pageReviewPrompt(input, scope, batchIndex, scopes.length);
      // maxMaterialCharacters is a packing target, not a source cutoff. An indivisible
      // record is admitted only if the actual provider body's token/cost reservation fits.
      signal.throwIfAborted();
      const limits = { ...config.limits, maxDurationMs: expiresAt - Date.now(), maxInputTokens: config.limits.maxInputTokens - usage.inputTokens, maxOutputTokens: config.limits.maxOutputTokens - usage.outputTokens, maxCostUsd: config.limits.maxCostUsd - usage.costUsd, maxToolCalls: 0, maxToolCharacters: 0 };
      if (limits.maxDurationMs <= 0 || limits.maxInputTokens <= 0 || limits.maxOutputTokens < 256 || limits.maxCostUsd <= 0) {
        failureReason = 'The total configured material parsing budget was exhausted; remaining batches were not processed.';
        break;
      }
      phase = 'snapshot';
      const snapshotId = await storeSnapshot({ pageReview: { capture: input.capture }, pageReviewScope: scope, model: PAGE_REVIEW_MODEL, contractVersion: PAGE_REVIEW_VERSION, instructionFingerprint: PAGE_REVIEW_INSTRUCTION_FINGERPRINT, limits, createdAt: Date.now(), expiresAt });
      phase = 'session_create';
      const client = new Client({ host: config.eveUrl, auth: { bearer: config.serviceToken }, headers: { 'x-saq-analysis-snapshot': snapshotId }, redirect: 'error' });
      session = (await client.sessions.create({ signal })).session;
      completed = false;
      let observed = false;
      let accounted = false;
      let result: unknown;
      failedStreamUpperBound = { inputTokens: config.limits.maxInputTokens, outputTokens: config.limits.maxOutputTokens, costUsd: config.limits.maxCostUsd };
      phase = 'model_stream';
      const stream = await session.send(prompt, { outputSchema: pageReviewModelSchema, signal });
      for await (const event of stream) {
        if (event.type === 'step.started') {
          if (event.data.modelId !== `saq-codex-proxy/${PAGE_REVIEW_MODEL}`) throw new Error('PAGE_REVIEW_MODEL_MISMATCH');
          observed = true;
          modelObserved = PAGE_REVIEW_MODEL;
        }
        if (event.type === 'actions.requested' || event.type === 'input.requested' || event.type === 'authorization.required') throw new Error('Material parsing requested unavailable tools');
        if (event.type === 'result.completed') result = event.data.result;
        if (event.type === 'step.completed') {
          const tokens = event.data.usage;
          if (!tokens || !Number.isSafeInteger(tokens.inputTokens) || !Number.isSafeInteger(tokens.outputTokens) || tokens.inputTokens! < 0 || tokens.outputTokens! < 0) throw new Error('Material parsing token usage missing');
          usage.inputTokens += tokens.inputTokens!;
          usage.outputTokens += tokens.outputTokens!;
          usage.costUsd += tokens.costUsd ?? (tokens.inputTokens! * limits.inputUsdPerMillion + tokens.outputTokens! * limits.outputUsdPerMillion) / 1_000_000;
          accounted = true;
          failedStreamUpperBound = undefined;
        }
        if (event.type === 'turn.failed' || event.type === 'session.failed') throw new Error(/ANALYSIS_LIMIT|ANALYSIS_TIME_LIMIT|ANALYSIS_MODEL_MISMATCH|PAGE_REVIEW_CONTRACT_MISMATCH/.test(event.data.message) ? event.data.message : `Material parsing ${event.type}`);
        if (event.type === 'turn.cancelled') throw new Error('Material parsing turn.cancelled');
        if (event.type === 'turn.completed') { completed = true; break; }
      }
      phase = 'budget_validation';
      if (!completed || !observed || !accounted || usage.inputTokens > config.limits.maxInputTokens || usage.outputTokens > config.limits.maxOutputTokens || !Number.isFinite(usage.costUsd) || usage.costUsd < 0 || usage.costUsd > config.limits.maxCostUsd) throw new Error('Material parsing did not complete within the total configured budget');
      phase = 'batch_validation';
      batches.push({ scope, result: validateModelPageReview(input, result, scope) });
      failedStreamUpperBound = undefined;
      session = undefined;
    }
    phase = 'merge';
    activeBatch = null;
    const semantic = mergePageReviewBatches(input, batches, failureReason);
    usage.durationMs = Date.now() - startedAt;
    phase = 'envelope_validation';
    const verified = validateStoredPageReview(input, { ...semantic, contractVersion: PAGE_REVIEW_VERSION, captureHash: input.capture.captureHash, modelRequested: PAGE_REVIEW_MODEL, modelObserved, parsedAt: new Date().toISOString(), usage, instructionFingerprint: PAGE_REVIEW_INSTRUCTION_FINGERPRINT });
    // Transient failures and budget-dependent omissions must remain retryable.
    if (!failureReason && canReusePageReview(verified)) {
      phase = 'cache_write';
      await mkdir(directory, { recursive: true, mode: 0o700 });
      const temporary = join(directory, `${key}.${randomUUID()}.tmp`);
      try {
        await writeFile(temporary, JSON.stringify(verified), { flag: 'wx', mode: 0o600 });
        await rename(temporary, file);
      } finally { await unlink(temporary).catch(error => { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }); }
    }
    return verified;
  } catch (error) {
    const reason = pageReviewFailureReason(input.signal?.aborted ? new DOMException('Cancelled', 'AbortError') : error, phase, activeBatch);
    usage.durationMs = Date.now() - startedAt;
    if (failedStreamUpperBound) {
      usage.inputTokens = Math.max(usage.inputTokens, failedStreamUpperBound.inputTokens);
      usage.outputTokens = Math.max(usage.outputTokens, failedStreamUpperBound.outputTokens);
      usage.costUsd = Number.isFinite(usage.costUsd) ? Math.max(usage.costUsd, failedStreamUpperBound.costUsd) : failedStreamUpperBound.costUsd;
      usage.accounting = 'upper_bound';
    }
    const semantic = batches.length ? mergePageReviewBatches(input, batches, reason) : unavailablePageReview(input, reason);
    return { ...unavailablePageReview(input, reason), ...semantic, modelObserved, usage };
  } finally {
    if (session && !completed) {
      try { await session.cancel({ signal: AbortSignal.timeout(5000) }); } catch { /* The immutable snapshot deadline still applies. */ }
    }
  }
}
