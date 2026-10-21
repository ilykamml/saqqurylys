import { createHash } from 'node:crypto';
import type { MaterialScope, MaterialTextInput, RiskAssessment, RiskFactorId, VerifiedRiskFact } from '../../../packages/analysis-contracts/src/index.js';
import { scoreRisk } from '../../../packages/analysis-contracts/src/index.js';
import type { Storage } from '../../../packages/db/src/storage.js';
import type { MaterialCapture } from '../../../packages/connectors/src/page-review.js';
import type { NormalizedSourceRecord } from '../../../packages/connectors/src/types.js';
import { evaluateMicroMaterialRisk, type MicroMaterialEvidence, type MicroMaterialRiskResult } from '../../analysis/src/micro-risk.js';
import { runMicroMaterialAnalysis, type ValidatedMaterialDigest } from '../../analysis/src/micro-material.js';
import { runMicroReportEdit, type MicroReport, type MicroReportEditInput } from '../../analysis/src/micro-report.js';
import type { AcquiredMaterial, HubResult, Scope } from './micro-search-hub.js';

type SourceAttribution = { name: string; author?: string | null };
type CaptureEvidenceRef = MicroMaterialEvidence & { captureHash: string; rawHash: string; start: number; end: number; quote: string };
type MaterialTiming = { queuedAt: string; startedAt: string | null; finishedAt: string | null; queueMs: number | null; durationMs: number | null; inputCharacters: number; providerUsage: null };
type MaterialState = { ref: string; inputKey: string; inputStoredKey: string; materialId: string; sourceVersionId: string; digest: ValidatedMaterialDigest | null; digestStoredKey: string | null; risk: MicroMaterialRiskResult | null; error: string | null; scope: MaterialScope; bindingVerified: boolean; attribution: string; source: { title: string; author: string | null; publishedAt: string | null }; evidence: CaptureEvidenceRef[]; summary: string; timing: MaterialTiming };
type MicroValidatedRisk = { states: Record<RiskFactorId, 'confirmed' | 'unknown'>; factors: VerifiedRiskFact[]; assessment: RiskAssessment | null; scope: MaterialScope };
export type MicroAnalysisState = { version: 1; revision: number; materials: MaterialState[]; report: MicroReport | null; reportStoredKey: string | null; pending: string[]; validatedRisk: MicroValidatedRisk; status: 'running' | 'complete' | 'partial' | 'cancelled'; latestAt: string };
export interface MicroAnalysisInput {
  name: string;
  city: string;
  runId: string;
  storage: Storage;
  signal: AbortSignal;
  updates: AsyncIterable<HubResult>;
  sources: ReadonlyMap<string, SourceAttribution>;
  onState(state: MicroAnalysisState): Promise<void>;
  onImageCandidates?(material: AcquiredMaterial, capture: MaterialCapture, normalized: NormalizedSourceRecord): Promise<void>;
}
const MAX_MATERIALS_IN_FLIGHT = 30;
const EDIT_INTERVAL_MS = 20_000;
const emptyScope = (): MaterialScope => ({ projectId: null, partIds: [], companyBins: [] });
const privateId = (kind: string, runId: string, ...parts: string[]) => `private-${kind}:${createHash('sha256').update([runId, ...parts].join('\0')).digest('hex')}`;
function nativeProjectWitness(capture: MaterialCapture, name: string): boolean {
  const canonical = (value: string) => value.normalize('NFKC').toLocaleLowerCase('ru').replace(/ё/gu, 'е').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
  const target = canonical(name);
  if (!target) return false;
  const targetPattern = new RegExp(`(?:^| )${target}(?:$| (?!\\d))`, 'u');
  const blocks = usefulBlocks(capture);
  return blocks.some((block, index) => {
    const text = capture.text.slice(block.start, block.end);
    if (!targetPattern.test(canonical(text))) return false;
    return [blocks[index - 1], block, blocks[index + 1]].some(context => {
      if (!context) return false;
      const contextText = capture.text.slice(context.start, context.end);
      return /(?:^|[^\p{L}\p{N}])жк(?:$|[^\p{L}\p{N}])|жил\p{L}*\s+комплекс|жилищ\p{L}*\s+комплекс/iu.test(contextText);
    });
  });
}

function projectScope(scope: Scope, runId: string, identityKey: string, verified: boolean): MaterialScope {
  if (!verified || (scope.kind !== 'project' && scope.kind !== 'building')) return emptyScope();
  const projectId = privateId('project', runId, identityKey);
  const partIds = scope.kind === 'building' ? scope.buildingKeys.map(key => privateId('part', runId, key)) : [];
  return { projectId, partIds, companyBins: [] };
}

function usefulBlocks(capture: MaterialCapture): MaterialCapture['blocks'] {
  return capture.blocks.filter(block => ['heading', 'paragraph', 'list', 'table', 'caption', 'structured_field'].includes(block.kind)
    && block.start >= 0 && block.end > block.start && block.end <= capture.text.length
    && capture.text.slice(block.start, block.end).trim().length > 0);
}

export function makeMicroMaterialInput(material: AcquiredMaterial, capture: MaterialCapture, name: string, city: string, attribution: SourceAttribution, normalized: NormalizedSourceRecord,
  runId: string, identity: HubResult['identity']): { input: MaterialTextInput; evidence: CaptureEvidenceRef[]; scope: MaterialScope; bindingVerified: boolean } | null {
  if (material.state === 'unreadable' || material.state === 'saved_raw' || material.admission.relation === 'contradicted') return null;
  const blocks = usefulBlocks(capture);
  if (!blocks.length) return null;
  const exactIdentity = identity.status === 'resolved' && identity.level === 'exact' && identity.canonicalKey !== null;
  const hostProjectBinding = exactIdentity && material.admission.relation === 'candidate' && nativeProjectWitness(capture, identity.requested.name);
  const quotedProjectBinding = exactIdentity && material.admission.relation === 'supported' && material.admission.matches.includes('project')
    && material.scope.kind === 'unresolved' && nativeProjectWitness(capture, identity.requested.name)
    && !/(?:^|[^\p{L}\p{N}])(?:корпус\p{L}*|корп\.|блок\p{L}*|секци\p{L}*|строени\p{L}*|литер\p{L}*|очеред[ьи]|кезек\p{L}*)(?:$|[^\p{L}\p{N}])/iu.test(capture.text);
  const bindingVerified = exactIdentity && ((material.admission.relation === 'supported' && (material.scope.kind === 'project' || material.scope.kind === 'building')
    && targetWitness(capture.text, identity.requested.name)) || quotedProjectBinding || hostProjectBinding);
  const scope = (hostProjectBinding || quotedProjectBinding) && material.scope.kind !== 'project' && material.scope.kind !== 'building'
    ? { projectId: privateId('project', runId, identity.canonicalKey ?? ''), partIds: [], companyBins: [] }
    : projectScope(material.scope, runId, identity.canonicalKey ?? '', bindingVerified);
  const ref = `source:${material.key}`;
  const metadata = normalized.metadata as Record<string, unknown> | undefined;
  const saleListing = metadata?.saleListing;
  const nativeUrl = metadata?.krishaSale && saleListing && typeof saleListing === 'object'
    && typeof (saleListing as Record<string, unknown>).sourceUrl === 'string' ? (saleListing as Record<string, unknown>).sourceUrl as string : null;
  const segments = [
    ...blocks.map(block => ({ ref: `${ref}:block:${block.index}`, text: capture.text.slice(block.start, block.end), kind: block.kind === 'structured_field' ? 'source_fields' as const : 'prose' as const })),
    ...(nativeUrl ? [{ ref: `${ref}:native-url`, text: nativeUrl, kind: 'prose' as const }] : []),
  ];
  const key = createHash('sha256').update(JSON.stringify({ captureHash: capture.captureHash, scope, policy: 'micro-useful-blocks-v1' })).digest('hex');
  const title = blocks.find(block => block.kind === 'heading');
  const analysisInput: MaterialTextInput = { key, source: { ref, name: attribution.name, title: title ? capture.text.slice(title.start, title.end) : normalized.title || name,
    author: attribution.author ?? null, dates: normalized.dates.map(date => ({ role: date.kind, value: date.value })) },
    object: { name, city, scope }, segments, coverage: { complete: capture.completeness.text === 'complete', reason: capture.completeness.text === 'complete' ? null : 'Acquired source text is partial.' }, alreadyCovered: [] };
  const provenance = { materialId: privateId('material', runId, material.rawHash),
    sourceVersionId: privateId('source-version', runId, capture.captureHash), extractionVersion: capture.parserVersion };
  const evidence: CaptureEvidenceRef[] = blocks.map(block => {
    const text = capture.text.slice(block.start, block.end);
    return { ...provenance, ref: `${ref}:block:${block.index}`, captureHash: capture.captureHash, rawHash: material.rawHash,
      sourceUrl: capture.origin.sourceUrl, locator: block.locator, start: block.start, end: block.end, text, quote: text,
      kind: block.kind === 'structured_field' ? 'source_fields' : 'prose' };
  });
  if (nativeUrl) evidence.push({ ...provenance, ref: `${ref}:native-url`, captureHash: capture.captureHash, rawHash: material.rawHash,
    sourceUrl: nativeUrl, locator: 'metadata:saleListing.sourceUrl', start: -1, end: -1, text: nativeUrl, quote: nativeUrl, kind: 'prose' });
  return { input: analysisInput, evidence, scope, bindingVerified };
}
function targetWitness(text: string, name: string): boolean {
  const canonical = (value: string) => value.normalize('NFKC').toLocaleLowerCase('ru').replace(/ё/gu, 'е').replace(/[^\p{L}\p{N}]+/gu, '');
  const target = canonical(name);
  return target.length > 0 && canonical(text).includes(target);
}
function nativeListingBinding(material: AcquiredMaterial, capture: MaterialCapture, normalized: NormalizedSourceRecord, materialId: string, versionId: string) {
  const metadata = normalized.metadata as Record<string, unknown> | undefined;
  const sale = metadata?.krishaSale;
  const listing = metadata?.saleListing;
  if (!sale || typeof sale !== 'object' || !listing || typeof listing !== 'object') return undefined;
  const listingRecord = listing as Record<string, unknown>;
  if (typeof listingRecord.sourceUrl !== 'string' || !Array.isArray(listingRecord.provenance)) return undefined;
  return { materialId, materialVersionId: versionId, materialUrl: material.canonicalUrl, selectedSourceUrl: capture.origin.sourceUrl,
    nativeSale: sale, listing: { sourceUrl: listingRecord.sourceUrl, provenance: listingRecord.provenance } };
}
function safeError(error: unknown): string { return (error instanceof Error ? error.message : String(error)).replace(/(Bearer\s+)[^\s]+/giu, '$1[redacted]').replace(/(api[_-]?key|token|secret)=([^&\s]+)/giu, '$1=[redacted]'); }
function refsForInput(digest: ValidatedMaterialDigest | null): string[] {
  if (!digest) return [];
  return [...new Set([...digest.recommendations.flatMap(item => item.references), ...digest.reportImpact.references, ...digest.statements.flatMap(item => item.references)])];
}
function segmentText(input: MaterialTextInput, ref: string): string { return input.segments.find(segment => segment.ref === ref)?.text ?? ''; }

/** Runs source-grounded material reads, deterministic R validation, and one coalesced saved report. */
export async function runMicroAnalysis(input: MicroAnalysisInput, initial?: HubResult): Promise<MicroAnalysisState> {
  const failureController = new AbortController();
  const signal = AbortSignal.any([input.signal, failureController.signal]);
  const failure: { failed: boolean; error?: unknown } = { failed: false };
  const fail = (error: unknown): void => {
    if (!failure.failed) { failure.failed = true; failure.error = error; }
    failureController.abort(failure.error);
  };
  const emptyStates = Object.fromEntries((['R1', 'R2', 'R3', 'R4', 'R5', 'R6'] as const).map(factor => [factor, 'unknown' as const])) as Record<RiskFactorId, 'confirmed' | 'unknown'>;
  const state: MicroAnalysisState = { version: 1, revision: 0, materials: [], report: null, reportStoredKey: null, pending: [],
    validatedRisk: { states: emptyStates, factors: [], assessment: null, scope: emptyScope() }, status: 'running', latestAt: new Date().toISOString() };
  const seenContent = new Set<string>();
  const seen = new Set<string>();
  const active = new Set<Promise<void>>();
  const queue: AcquiredMaterial[] = [];
  const queuedAt = new Map<string, string>();
  const inputs = new Map<string, MaterialTextInput>();
  const sourceFootnotes: MicroReportEditInput['sourceFootnotes'] = [];
  const impactRefs = new Set<string>();
  const bindingContexts = new Map<string, { material: AcquiredMaterial; capture: MaterialCapture; normalized: NormalizedSourceRecord; source: SourceAttribution }>();
  let bindingRefresh = Promise.resolve();
  const refreshBinding = async (entry: MaterialState, context: { material: AcquiredMaterial; capture: MaterialCapture; normalized: NormalizedSourceRecord; source: SourceAttribution }, digestChanged = false) => {
    const projected = makeMicroMaterialInput(context.material, context.capture, input.name, input.city, context.source, context.normalized, input.runId, latestIdentity);
    if (!projected) return;
    const changed = entry.bindingVerified !== projected.bindingVerified || JSON.stringify(entry.scope) !== JSON.stringify(projected.scope);
    if (!changed && entry.risk && !digestChanged) return;
    const prior = inputs.get(entry.inputKey);
    if (!prior) return;
    const rebound: MaterialTextInput = { ...prior, object: { ...prior.object, scope: projected.scope } };
    if (changed) {
      inputs.set(entry.inputKey, rebound);
      const stored = await input.storage.put(Buffer.from(JSON.stringify(rebound)), 'private');
      entry.inputStoredKey = stored.key;
      entry.scope = projected.scope;
      entry.bindingVerified = projected.bindingVerified;
      entry.evidence = projected.evidence;
    }
    const nativeListing = entry.digest
      ? nativeListingBinding(context.material, context.capture, context.normalized, entry.materialId, entry.sourceVersionId) : undefined;
    entry.risk = evaluateMicroMaterialRisk({ input: rebound, digest: entry.digest, evidence: projected.evidence,
      binding: { verified: projected.bindingVerified, materialKind: context.normalized.kind, projectStage: context.normalized.project?.stage ?? 'unknown', scope: projected.scope,
        scopeExcludedReferences: entry.digest?.scopeExcludedReferences,
        projectStageEvidence: context.normalized.provenance
          .filter(({ locator, quote }) => typeof quote === 'string' && /(?:stateText|act_number|act_date)/iu.test(locator))
          .map(({ sourceUrl, locator, quote }) => ({ sourceUrl, locator, quote })),
        ...(nativeListing ? { nativeListing } : {}) } });
    if (entry.risk.factors.length) impactRefs.add(entry.ref);
    state.revision += 1;
    await persist();
    if (!state.report && entry.digest) void startComposer().catch(fail);
  };
  let latestIdentity = initial?.identity ?? { status: 'unresolved' as const, level: null, requested: { name: input.name, city: input.city }, canonicalKey: null, candidates: [], reasons: [] };
  let composerPromise: Promise<void> | null = null;
  const recomputeRisk = () => {
    const byFactor = new Map<RiskFactorId, VerifiedRiskFact>();
    const stageBindings = state.materials.flatMap(item => item.bindingVerified && item.risk?.boundProjectStage
      ? [item.risk.boundProjectStage] : []);
    const samePhysicalScope = (left: MaterialScope, right: MaterialScope) => left.projectId !== null
      && left.projectId === right.projectId
      && left.partIds.length === right.partIds.length
      && left.partIds.every(part => right.partIds.includes(part));
    const hasCommissionedConflict = (scope: MaterialScope) => stageBindings.some(binding =>
      binding.projectStage === 'commissioned' && binding.evidence.length > 0 && samePhysicalScope(binding.scope, scope));
    const hasUncommissionedStage = (scope: MaterialScope) => stageBindings.some(binding =>
      ['construction', 'paused', 'not_commissioned'].includes(binding.projectStage)
      && binding.evidence.length > 0 && samePhysicalScope(binding.scope, scope));
    const stageEvidenceForScope = (scope: MaterialScope) => stageBindings
      .filter(binding => ['construction', 'paused', 'not_commissioned'].includes(binding.projectStage)
        && binding.evidence.length > 0 && samePhysicalScope(binding.scope, scope))
      .flatMap(binding => binding.evidence);
    let scope = emptyScope();
    for (const item of state.materials) if (item.bindingVerified && item.risk) {
      if (!scope.projectId) scope = item.scope;
      for (const fact of item.risk.factors) {
        if (fact.factor === 'R3' && hasCommissionedConflict(item.scope)) continue;
        const stageEvidence = fact.factor === 'R3' ? stageEvidenceForScope(item.scope) : [];
        const evidence = [...fact.evidence, ...stageEvidence].filter((citation, index, all) =>
          all.findIndex(other => other.evidenceId === citation.evidenceId && other.sourceVersionId === citation.sourceVersionId
            && other.start === citation.start && other.end === citation.end) === index);
        if (!byFactor.has(fact.factor)) byFactor.set(fact.factor, evidence.length === fact.evidence.length
          ? fact : { ...fact, evidence });
      }
      const candidate = item.risk.advertisementR3Candidate;
      if (candidate && !byFactor.has('R3') && hasUncommissionedStage(item.scope) && !hasCommissionedConflict(item.scope)) {
        const stage = stageBindings.find(binding => binding.projectStage === 'not_commissioned' && binding.evidence.length > 0 && samePhysicalScope(binding.scope, item.scope))
          ?? stageBindings.find(binding => ['construction', 'paused'].includes(binding.projectStage) && binding.evidence.length > 0 && samePhysicalScope(binding.scope, item.scope))!;
        const evidence = [...candidate.evidence, ...stageEvidenceForScope(item.scope)].filter((citation, index, all) =>
          all.findIndex(other => other.evidenceId === citation.evidenceId && other.sourceVersionId === citation.sourceVersionId
            && other.start === citation.start && other.end === citation.end) === index);
        byFactor.set('R3', {
          ...candidate,
          evidence,
          explanation: `Сохранена реклама жилья, связанная с подтвержденным объектом. Отдельный источник фиксирует стадию: ${stage.projectStage}.`,
          details: { ...candidate.details, projectStage: stage.projectStage },
        });
      }
    }
    const factors = [...byFactor.values()];
    const states = { ...emptyStates };
    for (const fact of factors) states[fact.factor] = 'confirmed';
    state.validatedRisk = { states, factors, assessment: factors.length ? scoreRisk(factors) : null, scope };
  };
  const persist = async () => {
    if (failure.failed) throw failure.error;
    recomputeRisk();
    state.latestAt = new Date().toISOString();
    try { await input.onState(structuredClone(state)); }
    catch (error) { fail(error); throw error; }
  };
  const startComposer = async () => {
    if (signal.aborted) return;
    if (composerPromise) return composerPromise;
    const reportInputs = state.report ? [...impactRefs] : state.materials.filter(item => item.digest).map(item => item.ref);
    if (!reportInputs.length) return;
    const revision = state.revision;
    const materials = state.materials.filter(item => reportInputs.includes(item.ref) && item.digest);
    const allowedReferences = state.materials.filter(item => item.digest)
      .flatMap(item => refsForInput(item.digest).map(ref => ({ ref, scope: item.scope })));
    const uniqueAllowed = [...new Map(allowedReferences.map(item => [item.ref, item])).values()];
    const newImpactMaterials = materials.flatMap(item => {
      const materialInput = inputs.get(item.inputKey)!;
      // A digest summary spans many refs; attaching it to the first impact ref
      // misattributes unrelated facts (for example, a deadline to payment terms).
      return item.digest!.statements.flatMap(statement => {
        const quotes = statement.references.map(ref => ({ ref, text: segmentText(materialInput, ref) })).filter(quote => quote.text);
        if (!quotes.length) return [];
        return [{ ref: quotes[0]!.ref, summary: statement.text,
          reason: item.digest!.reportImpact.reason || 'Source material was read.', scope: item.scope, quotes }];
      });
    });
    const task = (async () => {
      try {
        const report = await runMicroReportEdit({ baseVersion: state.report?.version ?? 0, inputRevision: revision, currentReport: state.report,
          sourceFootnotes: sourceFootnotes.filter(item => uniqueAllowed.some(ref => ref.ref === item.ref)), newImpactMaterials,
          allowedReferences: uniqueAllowed, asOf: new Date().toISOString() }, signal);
        state.report = { ...report, scores: null, pending: state.pending };
        const saved = await input.storage.put(Buffer.from(JSON.stringify(state.report)), 'private');
        state.reportStoredKey = saved.key;
        for (const ref of reportInputs) impactRefs.delete(ref);
        await persist();
      } catch (error) {
        if (failure.failed) throw failure.error;
        state.pending = [...new Set([...state.pending, `Report edit failed: ${safeError(error)}`])];
        await persist();
      }
      finally { composerPromise = null; }
    })();
    composerPromise = task;
    await task;
  };
  const dispatch = (material: AcquiredMaterial) => {
    if (!material.captureKey || seen.has(material.key) || seenContent.has(material.rawHash) || signal.aborted) return;
    seen.add(material.key);
    seenContent.add(material.rawHash);
    const source = input.sources.get(material.sourceId) ?? { name: material.sourceId };
    const queued = queuedAt.get(material.key) ?? new Date().toISOString();
    const started = new Date().toISOString();
    let entry: MaterialState | undefined;
    const task = (async () => {
      try {
        const capture = JSON.parse(Buffer.from(await input.storage.get(material.captureKey!)).toString('utf8')) as MaterialCapture;
        if (!material.normalizedKey) throw new Error('Normalized source record is missing from private capture storage.');
        const normalized = JSON.parse(Buffer.from(await input.storage.get(material.normalizedKey)).toString('utf8')) as NormalizedSourceRecord;
        await input.onImageCandidates?.(material, capture, normalized);
        const projected = makeMicroMaterialInput(material, capture, input.name, input.city, source, normalized, input.runId, latestIdentity);
        if (!projected) return;
        const inputFile = await input.storage.put(Buffer.from(JSON.stringify(projected.input)), 'private');
        inputs.set(projected.input.key, projected.input);
        bindingContexts.set(projected.input.key, { material, capture, normalized, source });
        const ref = `digest:${material.key}`;
        const attribution = `${source.name} — ${capture.origin.sourceUrl}`;
        const materialId = privateId('material', input.runId, material.rawHash);
        const sourceVersionId = privateId('source-version', input.runId, capture.captureHash);
        entry = { ref, inputKey: projected.input.key, inputStoredKey: inputFile.key, materialId, sourceVersionId, digest: null, digestStoredKey: null,
          risk: null, error: null, scope: projected.scope, bindingVerified: projected.bindingVerified, attribution,
          source: { title: normalized.title || source.name, author: source.author ?? null, publishedAt: normalized.dates[0]?.value ?? null },
          evidence: projected.evidence, summary: '',
          timing: { queuedAt: queued, startedAt: started, finishedAt: null, queueMs: Date.parse(started) - Date.parse(queued), durationMs: null,
            inputCharacters: projected.input.segments.reduce((sum, segment) => sum + segment.text.length, 0), providerUsage: null } };
        state.materials.push(entry);
        // Persist exact native stage before awaiting a material-model request that may time out.
        await refreshBinding(entry, bindingContexts.get(entry.inputKey)!);
        const digest = await runMicroMaterialAnalysis(projected.input, signal);
        const stored = await input.storage.put(Buffer.from(JSON.stringify(digest)), 'private');
        entry.digest = digest; entry.digestStoredKey = stored.key; entry.summary = digest.summary;
        await refreshBinding(entry, bindingContexts.get(entry.inputKey)!, true);
        if (digest.reportImpact.value || digest.status === 'partial' || digest.unknowns.length || (entry.risk?.factors.length ?? 0)) impactRefs.add(ref);
        for (const citedRef of refsForInput(digest)) if (!sourceFootnotes.some(item => item.ref === citedRef)) {
          const statements = digest.statements.filter(item => item.references.includes(citedRef)).map(item => item.text);
          sourceFootnotes.push({ ref: citedRef, attribution,
            lunaSummary: statements.length ? statements.join('\n') : segmentText(projected.input, citedRef).slice(0, 4000) });
        }
        if (!state.report) void startComposer().catch(fail);
      } catch (error) {
        if (failure.failed) throw failure.error;
        if (entry) entry.error = safeError(error);
        state.pending.push(`${material.key}: ${safeError(error)}`);
      } finally {
        if (entry) {
          const finished = new Date().toISOString();
          entry.timing = { ...entry.timing, finishedAt: finished, durationMs: Date.parse(finished) - Date.parse(started) };
          state.revision += 1;
        }
        if (!failure.failed) await persist();
      }
    })().finally(() => active.delete(task)).catch(fail);
    active.add(task);
  };
  const pump = () => { while (active.size < MAX_MATERIALS_IN_FLIGHT && queue.length && !signal.aborted) dispatch(queue.shift()!); };
  const priority = (material: AcquiredMaterial) => (material.admission.relation === 'supported' ? 0 : 1) * 4
    + (material.admission.matches.includes('project') ? 0 : 2)
    + (material.scope.kind === 'project' || material.scope.kind === 'building' ? 0 : 1);
  const accept = (result: HubResult) => {
    latestIdentity = result.identity;
    bindingRefresh = bindingRefresh.then(async () => {
      for (const entry of state.materials) {
        const context = bindingContexts.get(entry.inputKey);
        if (context) await refreshBinding(entry, context);
      }
    }).catch(error => {
      if (failure.failed) throw failure.error;
      state.pending.push(`Binding refresh failed: ${safeError(error)}`);
      return persist();
    }).catch(fail);
    for (const material of result.materials) if (material.captureKey && !seen.has(material.key) && !seenContent.has(material.rawHash)
      && !queue.some(item => item.key === material.key || item.rawHash === material.rawHash)) {
      queuedAt.set(material.key, new Date().toISOString());
      queue.push(material);
    }
    queue.sort((left, right) => priority(left) - priority(right));
    pump();
  };
  if (initial) accept(initial);
  const tick = setInterval(() => { void startComposer().catch(fail); }, EDIT_INTERVAL_MS);
  const stopped = Promise.withResolvers<void>();
  const abort = () => { clearInterval(tick); stopped.resolve(); };
  signal.addEventListener('abort', abort, { once: true });
  if (signal.aborted) abort();
  const iterator = input.updates[Symbol.asyncIterator]();
  try {
    let nextUpdate: Promise<void> | null = null;
    let updatesDone = false;
    while (!signal.aborted && (!updatesDone || queue.length || active.size)) {
      pump();
      if (!updatesDone && !nextUpdate) nextUpdate = iterator.next().then(update => {
        if (signal.aborted) return;
        if (update.done) updatesDone = true;
        else accept(update.value);
      }).catch(fail).finally(() => { nextUpdate = null; });
      const pending = [...active];
      if (nextUpdate) pending.push(nextUpdate);
      await Promise.race([...pending, stopped.promise]);
    }
    if (!signal.aborted) {
      await bindingRefresh;
      await startComposer();
      if (state.report && impactRefs.size && !signal.aborted) await startComposer();
    }
  } catch (error) {
    fail(error);
  } finally {
    clearInterval(tick);
    signal.removeEventListener('abort', abort);
    // No material/composer callback may outlive the root job, including cancellation.
    await Promise.allSettled([...active, bindingRefresh, ...(composerPromise ? [composerPromise] : [])]);
    state.status = signal.aborted ? 'cancelled' : state.pending.length ? 'partial' : 'complete';
    if (state.report) state.report = { ...state.report, pending: [...state.pending] };
    if (!failure.failed) await persist();
  }
  if (failure.failed) throw failure.error;
  return state;
}
