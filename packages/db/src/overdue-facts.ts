import { createHash } from 'node:crypto';
import { deriveVerifiedOverdueFactors, overdueDeadlineEnd, type OverdueCompletionCard } from '../../analysis-contracts/src/overdue-factors.js';
import { snapshotSourceFacts } from '../../analysis-contracts/src/structured-facts.js';
import { dateRange } from '../../analysis-contracts/src/validation.js';
import type { AnalysisScope, EvidenceCitation, EvidenceFragment, SourceFact } from '../../analysis-contracts/src/types.js';
import { mayUseMaterialInAi } from './ai-permissions.js';
import { mutateState, type StoredRiskFact, type StoreState } from './state.js';
import { enqueueAnalysisInState } from './queue.js';
import { getPool } from './client.js';

interface CalendarDependency {
  materialId: string;
  materialVersionId: string;
  sourceVersionId: string;
  extractionVersion: string;
  rawHash: string;
  significantHash: string;
  planned: { value: string | null; raw: string | null; provenance: Record<string, unknown> | null };
  actual: { state: OverdueCompletionCard['actualCompletion']['state']; value: string | null; raw: string | null; provenance: Record<string, unknown> | null };
  plannedEvidence: EvidenceCitation[];
  actualEvidence: EvidenceCitation[];
}

interface CalendarScopeInput {
  scope: AnalysisScope;
  cards: OverdueCompletionCard[];
  fragments: EvidenceFragment[];
  dependencies: CalendarDependency[];
  blockedByInvalidActual: boolean;
}

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

/** Extract only the adapter's bounded date provenance, never arbitrary source metadata. */
function dateProvenance(value: unknown): Record<string, unknown> | null {
  if (!record(value) || typeof value.sourceUrl !== 'string' || typeof value.locator !== 'string') return null;
  return { sourceUrl: value.sourceUrl, locator: value.locator, ...(typeof value.quote === 'string' ? { quote: value.quote } : {}) };
}

function dateCitation(facts: SourceFact[], key: string, raw: string | null, normalized: string | null): EvidenceCitation | null {
  const fact = facts.find(fact => fact.group.kind === 'source' && fact.key === key
    && (raw !== null && fact.value === raw.trim() || normalized !== null && fact.value === normalized));
  return fact?.evidence[0] ?? null;
}

/** The full expanded project state is mandatory. No storage reads or job scheduling occur here. */
export function refreshOverdueFactsInState(state: StoreState, projectId: string, asOf: string): { changed: boolean; inputFingerprint: string | null } {
  if (!/^\d{4}-\d{2}-\d{2}$/u.test(asOf) || asOf.startsWith('0000-') || !dateRange(asOf)) throw new Error('Для календарной просрочки нужен корректный день YYYY-MM-DD.');
  const prefix = `calendar-overdue-${projectId}-`;
  const owned = state.riskFacts.filter(row => row.id.startsWith(prefix) && row.subject.type === 'project' && row.subject.id === projectId
    && row.fact.factor === 'R6' && row.fact.verifiedBy === 'deterministic');
  const project = state.projects.find(project => project.id === projectId);
  const bindingVerified = project?.identityStatus === 'confirmed' && !project.redirectedTo;
  const groups = new Map<string, CalendarScopeInput>();

  if (bindingVerified) for (const material of state.materials) {
    const links = material.links.filter(link => link.confirmed && link.subject.type === 'project');
    if (links.length !== 1 || links[0]!.subject.id !== projectId) continue;
    const link = links[0]!;
    if (link.partIds.some(id => !project.parts.some(part => part.id === id))) continue;
    // selectedVersionId is a historical UI selection, not the analysis input selector.
    const version = material.versions.find(version => version.id === material.currentVersionId);
    const source = state.sources.find(source => source.id === material.sourceId);
    if (!version || !source || material.rights !== 'public' || material.metadata.aiUsePermitted === false
      || !mayUseMaterialInAi(source, { ...material.metadata, ...version.metadata })
      || version.metadata?.analysisInput && source.config.aiUse !== true || version.metadata?.publicQuotation
      || !['ready', 'partial'].includes(version.extractionStatus)) continue;
    const fragments = version.fragments.filter(fragment => fragment.public && fragment.materialId === material.id
      && fragment.sourceVersionId === version.sourceVersionId && fragment.extractionVersion === version.extractionVersion
      && fragment.origin !== 'article_quotation');
    if (!fragments.length) continue;
    // A participant tag does not create a different construction object or hide its counterevidence.
    const companyBins: string[] = [];
    // Source card partNames are descriptive only; never map phases by name or inherit a project date.
    const scope: AnalysisScope = { projectId, partIds: [...new Set(link.partIds)].sort(), companyBins: [...new Set(companyBins)].sort() };
    const facts = snapshotSourceFacts({ sourceId: material.sourceId, materialId: material.id, materialVersionId: version.id,
      sourceVersionId: version.sourceVersionId, scope, companyBins, contentType: version.contentType,
      extractionVersion: version.extractionVersion, text: version.text, metadata: version.metadata, evidence: fragments });
    const metadata = version.metadata?.completionCard;
    const isCompletionCard = ['homeportal-detail', 'homeportal-search'].includes(source.adapterId)
      && record(metadata) && metadata.scope === 'object_card' && record(metadata.planned) && record(metadata.actualCompletion);
    const plannedFacts = facts.filter(fact => fact.group.kind === 'source' && fact.key === 'planned_completion');
    const actualFacts = facts.filter(fact => fact.group.kind === 'source' && fact.key === 'commissioning_act_date');
    if (!isCompletionCard && !plannedFacts.length && !actualFacts.length) continue;
    const key = JSON.stringify(scope);
    let group = groups.get(key);
    if (!group) {
      group = { scope, cards: [], fragments: [], dependencies: [], blockedByInvalidActual: false };
      groups.set(key, group);
    }
    group.fragments.push(...fragments);
    if (isCompletionCard) {
      const planned = metadata.planned as Record<string, unknown>;
      const actual = metadata.actualCompletion as Record<string, unknown>;
      const plannedRaw = typeof planned.raw === 'string' ? planned.raw : null;
      const plannedValue = typeof planned.value === 'string' ? planned.value : null;
      const actualRaw = typeof actual.raw === 'string' ? actual.raw : null;
      const actualValue = typeof actual.value === 'string' ? actual.value : null;
      const plannedEvidence = dateCitation(facts, 'planned_completion', plannedRaw, plannedValue);
      const actualEvidence = dateCitation(facts, 'commissioning_act_date', actualRaw, actualValue);
      // Explicit absence must retain the exact originating act_date field, even though no
      // empty quotation is fabricated as public evidence.
      const actualProvenance = dateProvenance(actual.provenance);
      const actualState = actual.state === 'absent' && (actual.raw === null || typeof actual.raw === 'string' && !actual.raw.trim())
        && actualProvenance?.locator === 'json:$.data.basicData.act_date' && typeof actualProvenance.quote === 'string' ? 'absent'
        : actual.state === 'present' && actualValue && actualEvidence ? 'present' : 'unavailable';
      if (actualState === 'unavailable' && actualRaw?.trim()) group.blockedByInvalidActual = true;
      const card: OverdueCompletionCard = { sourceVersionId: version.sourceVersionId, scope,
        plannedCompletion: plannedValue && plannedEvidence ? { value: plannedValue, evidence: plannedEvidence } : null,
        actualCompletion: actualState === 'present' ? { state: 'present', value: actualValue!, evidence: actualEvidence! } : { state: actualState } };
      group.cards.push(card);
      group.dependencies.push({ materialId: material.id, materialVersionId: version.id, sourceVersionId: version.sourceVersionId,
        extractionVersion: version.extractionVersion, rawHash: version.rawHash, significantHash: version.significantHash,
        planned: { value: plannedValue, raw: plannedRaw, provenance: dateProvenance(planned.provenance) },
        actual: { state: actualState, value: actualValue, raw: actualRaw, provenance: actualProvenance },
        plannedEvidence: plannedEvidence ? [plannedEvidence] : [], actualEvidence: actualEvidence ? [actualEvidence] : [] });
    } else {
      // Other adapters have no explicit absence contract. A single canonical date can
      // still be an alternative/counterinput; multi-phase prose is not a date assertion.
      const admissible = plannedFacts.filter(fact => /^\d{4}(?:-\d{2}(?:-\d{2})?|-Q[1-4])?$/u.test(fact.value));
      if (!admissible.length && !actualFacts.length) {
        if (!group.cards.length) groups.delete(key);
        continue;
      }
      for (const fact of admissible) group.cards.push({ sourceVersionId: version.sourceVersionId, scope,
        plannedCompletion: { value: fact.value, evidence: fact.evidence[0]! }, actualCompletion: { state: 'unavailable' } });
      if (actualFacts.length) group.cards.push({ sourceVersionId: version.sourceVersionId, scope, plannedCompletion: null,
        actualCompletion: { state: 'present', value: actualFacts[0]!.value, evidence: actualFacts[0]!.evidence[0]! } });
      group.dependencies.push({ materialId: material.id, materialVersionId: version.id, sourceVersionId: version.sourceVersionId,
        extractionVersion: version.extractionVersion, rawHash: version.rawHash, significantHash: version.significantHash,
        planned: { value: admissible.length === 1 ? admissible[0]!.value : null, raw: null, provenance: null },
        actual: { state: actualFacts.length ? 'present' : 'unavailable', value: actualFacts[0]?.value ?? null, raw: null, provenance: null },
        plannedEvidence: admissible.flatMap(fact => fact.evidence), actualEvidence: actualFacts.flatMap(fact => fact.evidence) });
    }
  }

  const desired: StoredRiskFact[] = [];
  const decisions: { scope: AnalysisScope; inputFingerprint: string; confirmed: boolean }[] = [];
  for (const [key, group] of [...groups.entries()].sort(([left], [right]) => left.localeCompare(right))) {
    group.dependencies.sort((left, right) => left.materialId.localeCompare(right.materialId) || left.materialVersionId.localeCompare(right.materialVersionId));
    const facts = deriveVerifiedOverdueFactors({ asOf, bindingVerified: !!bindingVerified && !group.blockedByInvalidActual, scope: group.scope, cards: group.cards, fragments: group.fragments });
    const fingerprint = createHash('sha256').update(JSON.stringify({ derivation: 'verified_calendar_overdue_v1', scope: group.scope,
      dependencies: group.dependencies, blockedByInvalidActual: group.blockedByInvalidActual, decision: facts.length ? 'confirmed' : 'unestablished' })).digest('hex');
    decisions.push({ scope: group.scope, inputFingerprint: fingerprint, confirmed: !!facts.length });
    for (const fact of facts) {
      const id = `${prefix}${createHash('sha256').update(key).digest('hex').slice(0, 24)}`;
      const previous = owned.find(row => row.id === id && row.fact.details?.calendarInputFingerprint === fingerprint);
      if (previous) {
        desired.push(previous);
        continue;
      }
      desired.push({ id, subject: { type: 'project', id: projectId },
        sourceVersionIds: [...new Set(group.dependencies.map(dependency => dependency.sourceVersionId))].sort(),
        fact: { ...fact, details: { ...fact.details, calendarInputFingerprint: fingerprint, sourceDependencies: group.dependencies } } });
    }
  }
  const inputFingerprint = decisions.length || owned.length ? createHash('sha256').update(JSON.stringify({ projectId, bindingVerified: !!bindingVerified,
    derivation: 'verified_calendar_overdue_v1', decisions })).digest('hex') : null;
  const changed = owned.length !== desired.length || desired.some(row => !owned.includes(row));
  if (changed) {
    const ownedIds = new Set(owned.map(row => row.id));
    state.riskFacts = state.riskFacts.filter(row => !ownedIds.has(row.id));
    state.riskFacts.push(...desired);
  }
  return { changed, inputFingerprint };
}

export function calendarAssessmentDay(now = new Date()): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Almaty', year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
}

/** Run only after ingestion commits, so cross-source decisions see the full project. */
export async function refreshProjectOverdueFacts(projectId: string, now = new Date()): Promise<{ changed: boolean; inputFingerprint: string | null }> {
  const asOf = calendarAssessmentDay(now);
  return mutateState(state => {
    const result = refreshOverdueFactsInState(state, projectId, asOf);
    if (result.changed) enqueueAnalysisInState(state, { type: 'project', id: projectId }, [], {
      immediate: true, inputFingerprint: `r6-calendar:${result.inputFingerprint ?? 'no-support'}`,
    });
    return result;
  }, { scope: { subjects: [{ type: 'project', id: projectId }], expandSubjects: true } });
}

/** Existing collector tick checks only selected Homeportal dates, not a daily AI run for every project. */
export async function refreshDueOverdueProjects(now = new Date()): Promise<number> {
  const asOf = calendarAssessmentDay(now);
  const candidates = await getPool().query<{project_id:string;planned:string}>(
    `SELECT DISTINCT l.subject_id AS project_id, v.payload #>> '{metadata,completionCard,planned,value}' AS planned
     FROM materials m JOIN material_versions v ON v.id=m.current_version_id
     JOIN material_links l ON l.material_id=m.id AND l.confirmed AND l.subject_type='project'
     JOIN projects p ON p.id=l.subject_id
     WHERE m.dataset='production' AND m.source_id IN ('homeportal-detail','homeportal-search')
       AND p.identity_status='confirmed' AND p.redirected_to IS NULL AND m.rights='public'
       AND v.payload #>> '{metadata,completionCard,actualCompletion,state}'='absent'
       AND NOT EXISTS (
         SELECT 1 FROM verified_risk_facts f WHERE f.subject_type='project' AND f.subject_id=p.id
           AND f.id LIKE 'calendar-overdue-' || p.id || '-%'
           AND f.payload #> '{fact,details,sourceDependencies}' @>
             jsonb_build_array(jsonb_build_object('materialId',m.id,'materialVersionId',v.id))
       )`);
  const due = new Set(candidates.rows.filter(row => {
    const end = overdueDeadlineEnd(row.planned);
    return end !== null && end < asOf;
  }).map(row => row.project_id));
  let changed = 0;
  for (const projectId of due) if ((await refreshProjectOverdueFacts(projectId, now)).changed) changed++;
  return changed;
}
