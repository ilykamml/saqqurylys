import { createHash } from 'node:crypto';
import { canonicalUrl, normalizeText } from '../../connectors/src/hash.js';
import { projectSearchName } from '../../connectors/src/entity-match.js';
import { validateSocialProfilePromotion, validateSocialPromotionProof, type MaterialCapture, type PageReviewResult, type SocialProfilePromotionContext } from '../../connectors/src/page-review.js';
import { deriveNativeApartmentSaleOffer, deriveVerifiedOfferFactors, findDirectHousingOffer, findDirectPaymentOffer } from '../../analysis-contracts/src/index.js';
import { krishaHousingPageKind } from '../../analysis-contracts/src/offer-factors.js';
import { isNativeHousingCatalogueCard } from '../../connectors/src/adapters/project-page-facts.js';
import type { AnalysisReport, EvidenceCitation, EvidenceFragment, SourceFact, SourceReadingContext, SourceVersionInput, VerifiedRiskFact } from '../../analysis-contracts/src/types.js';
import { RISK_CRITERIA } from '../../analysis-contracts/src/scoring.js';
import { sourceScopeIssues } from '../../analysis-contracts/src/validation.js';

import type { Material, MaterialVersion, Project } from '../../domain/src/index.js';
import type { StoreState } from './state.js';
import { nativeAdPublisherEvidence } from './native-ad-reading.js';

type RetainedSocialReview = { capture: MaterialCapture; review: PageReviewResult };
/** Only a confirmed, single-project advertisement can produce these two literal factors. */
export function recordOfferFactsInState(state:StoreState,material:Material):void{
  const prefix=`offer-${material.id}-`;
  state.riskFacts=state.riskFacts.filter(row=>!row.id.startsWith(prefix));
  if(krishaHousingPageKind(material.url))return; // Native catalogues are not ads; listing offers require the selected capture below.
  if(material.metadata.projectLocationScope==='project_media_only'||material.versions.find(version=>version.id===material.currentVersionId)?.metadata?.projectLocationScope==='project_media_only')return;
  const links=material.links.filter(link=>link.confirmed&&link.subject.type==='project');if(links.length!==1)return;
  const link=links[0]!;const project=state.projects.find(p=>p.id===link.subject.id);const version=material.versions.find(v=>v.id===material.currentVersionId);if(!project||!version)return;
  const parts=project.parts.filter(part=>link.partIds.includes(part.id));
  const projectStage=!link.partIds.length?project.stage:parts.length!==link.partIds.length?'unknown':parts.every(part=>part.stage==='construction'||part.stage==='paused')?'construction':parts.every(part=>part.stage===parts[0]!.stage)?parts[0]!.stage:'unknown';
  const entities=state.companies.flatMap(company=>company.legalEntities).filter(entity=>entity.id===link.legalEntityId);
  const facts=deriveVerifiedOfferFactors({materialKind:material.kind,projectStage,bindingVerified:project.identityStatus==='confirmed',scope:{projectId:project.id,partIds:[...link.partIds],companyBins:entities.map(entity=>entity.bin)},fragments:version.fragments});
  for(const fact of facts)state.riskFacts.push({id:`${prefix}${fact.factor}-${createHash('sha256').update(project.id).digest('hex').slice(0,16)}`,subject:{type:'material',id:material.id},sourceVersionIds:[version.sourceVersionId],fact});
}

export type SelectedOfferSource = { material: Material; version: MaterialVersion; source: SourceVersionInput; socialReview?: RetainedSocialReview; socialProfilePromotion?: SocialProfilePromotionContext };
type AdmittedOfferSource = SelectedOfferSource & { fragments: EvidenceFragment[] };
const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const sameParts = (left: readonly string[], right: readonly string[]) => left.length === right.length && new Set(left).size === left.length && left.every(id => right.includes(id));
const sameProjectScope = (left: SourceVersionInput['scope'], right: SourceVersionInput['scope']) => left.projectId === right.projectId && sameParts(left.partIds, right.partIds);
const coversScope = (proofs: readonly SourceVersionInput['scope'][], advertising: SourceVersionInput['scope']) =>
  proofs.some(proof => proof.projectId === advertising.projectId && !proof.partIds.length) ||
  advertising.partIds.length > 0 && advertising.partIds.every(id =>
    proofs.some(proof => proof.projectId === advertising.projectId && proof.partIds.includes(id)));

function retainedSocialConstruction(selected: AdmittedOfferSource, projects: readonly Project[]): EvidenceCitation[] {
  const { material, version, source, socialReview, socialProfilePromotion } = selected;
  if (!socialReview || source.scope.partIds.length !== 0 || source.scope.projectId === null) return [];
  const { capture, review } = socialReview;
  const projectId = source.scope.projectId;
  const links = material.links.filter(link => link.confirmed && link.subject.type === 'project');
  const project = projects.find(project => project.id === projectId && project.identityStatus === 'confirmed' && !project.redirectedTo);
  const websitePromotion = !!version.metadata?.socialPromotionProof && validateSocialPromotionProof(review, {
    capture, scope: { projectId, partIds: source.scope.partIds }, proof: version.metadata.socialPromotionProof,
  });
  const profilePromotion = !!socialProfilePromotion && socialProfilePromotion.scope.projectId === projectId
    && sameParts(socialProfilePromotion.scope.partIds, source.scope.partIds)
    && socialProfilePromotion.capture.captureHash === capture.captureHash
    && validateSocialProfilePromotion(review, socialProfilePromotion);
  if (!project || links.length !== 1 || links[0]!.subject.id !== project.id || !sameParts(links[0]!.partIds, source.scope.partIds) ||
    capture.origin.rawHash !== version.rawHash || capture.origin.sourceUrl !== source.sourceUrl || (!websitePromotion && !profilePromotion)) return [];
  const processed = new Set(review.coverage.blocks.filter(block => block.status === 'processed').map(block => block.index));
  const activeConstruction = /(?:продолжа(?:ется|ются)|вед(?:ется|утся)|стро(?:ится|ятся)|устанавлива(?:ется|ются)|жүргізілуде|жалғасуда)/iu;
  const activeConstructionClause = (verb: string) => new RegExp(`${verb}[,;:]?\\s+[^.!?\\n]{1,180}`, 'iu');
  const projectNames = [project.name, ...project.formerNames].map(name => projectSearchName(name).normalize('NFKC').trim().toLocaleLowerCase('ru'));
  return review.statements.flatMap(statement => {
    if (statement.kind !== 'status' || !activeConstruction.test(statement.text) ||
      !statement.subjectEntityIndices.some(index => review.entities.some(entity => entity.index === index &&
        entity.kind === 'project' && projectNames.includes(projectSearchName(entity.name).normalize('NFKC').trim().toLocaleLowerCase('ru'))))) return [];
    return statement.evidence.flatMap(proof => {
      if (proof.kind !== 'block' || !processed.has(proof.index)) return [];
      const block = capture.blocks.find(candidate => candidate.index === proof.index);
      const blockQuote = block && capture.text.slice(block.start, block.end);
      if (!block || blockQuote?.slice(proof.start, proof.end) !== proof.quote) return [];
      const verb = statement.text.match(activeConstruction)?.[0];
      if (!verb) return [];
      const normalizedQuote = normalizeText(proof.quote);
      const fragment = selected.fragments.flatMap(candidate => {
        const match = activeConstructionClause(verb).exec(candidate.text);
        if (!match) return [];
        const quote = match[0]!.trimEnd();
        const normalizedClause = normalizeText(quote);
        if (!normalizeText(blockQuote).includes(normalizedClause) || !normalizedQuote.includes(normalizedClause)) return [];
        return [{ candidate, quote, start: match.index! }];
      })[0];
      if (!fragment) return [];
      const start = fragment.start;
      return [{ evidenceId: fragment.candidate.id, sourceVersionId: source.id, quote: fragment.quote,
        start, end: start + fragment.quote.length }];
    });
  });
}

/** Only selected, exactly retained captures can supply internal advertising or native stage evidence. */
function admittedOfferSource(selected: SelectedOfferSource, projects: readonly Project[], evidence: readonly EvidenceFragment[], readings: readonly SourceReadingContext[]): EvidenceFragment[] {
  const { material, version, source } = selected;
  const links = material.links.filter(link => link.confirmed && link.subject.type === 'project');
  const project = projects.find(project => project.id === source.scope.projectId && project.identityStatus === 'confirmed' && !project.redirectedTo);
  if (!project || links.length !== 1 || links[0]!.subject.id !== project.id || !sameParts(links[0]!.partIds, source.scope.partIds) ||
    source.scope.partIds.some(id => !project.parts.some(part => part.id === id)) || source.identityStatus !== 'verified' ||
    !['public','metadata_only'].includes(material.rights) || source.materialId !== material.id || source.id !== version.sourceVersionId ||
    source.sourceUrl !== material.url || !['ready', 'partial'].includes(source.extractionStatus) ||
    !material.versions.some(original => original.id === version.id && original.sourceVersionId === source.id &&
      original.extractionVersion === version.extractionVersion && original.text === version.text)) return [];
  const nativePublisher = nativeAdPublisherEvidence(material, version, readings.find(reading => reading.materialId === material.id && reading.materialVersionId === version.id));
  return evidence.filter(fragment => fragment.materialId === material.id && fragment.sourceVersionId === source.id &&
    fragment.extractionVersion === version.extractionVersion && (version.fragments.some(original =>
      (original.public || material.rights === 'metadata_only' && !original.public) && original.id === fragment.id &&
      original.sourceVersionId === fragment.sourceVersionId && original.extractionVersion === fragment.extractionVersion &&
      original.locator === fragment.locator && original.text === fragment.text)
      || nativePublisher?.id === fragment.id && nativePublisher.locator === fragment.locator && nativePublisher.text === fragment.text));
}

/** A native interpretation must retain its own selected, exactly quoted source fields. */
function quotedSourceFact(selected: AdmittedOfferSource, facts: readonly SourceFact[], key: string, value: string): SourceFact | undefined {
  return facts.find(fact => fact.sourceId === selected.material.sourceId && fact.materialId === selected.material.id &&
    fact.materialVersionId === selected.version.id && fact.sourceVersionId === selected.source.id &&
    fact.extractionVersion === selected.version.extractionVersion && fact.group.kind === 'source' && fact.key === key &&
    fact.value === value && sameProjectScope(fact.scope, selected.source.scope) && fact.evidence.length > 0 &&
    fact.evidence.every(citation => citation.sourceVersionId === selected.source.id && citation.quote.length > 0 &&
      Number.isInteger(citation.start) && Number.isInteger(citation.end) && citation.start >= 0 && citation.end > citation.start &&
      selected.fragments.some(fragment => fragment.id === citation.evidenceId && citation.end <= fragment.text.length &&
        fragment.text.slice(citation.start, citation.end) === citation.quote)));
}

/** Both interpretations belong to the same successfully normalized native object-card capture. */
function nativeHomeportalCompletion(selected: AdmittedOfferSource): {
  objectId: string; reported: Record<string, unknown>; actual: Record<string, unknown>; provenance: Record<string, unknown>;
} | undefined {
  const metadata = selected.version.metadata;
  const reported = metadata?.sourceReported;
  const completion = metadata?.completionCard;
  const objectId = selected.source.sourceUrl?.match(/^https:\/\/homeportal\.kz\/ru\/projects\/(\d{1,10})$/u)?.[1];
  if (!['homeportal-search', 'homeportal-detail'].includes(selected.material.sourceId) || !objectId ||
    !record(reported) || !['homeportal-json-4', 'homeportal-json-5', 'homeportal-json-6', 'homeportal-json-7'].includes(String(reported.parser)) ||
    (selected.version.extractionVersion !== reported.parser && !selected.version.extractionVersion.startsWith(`${reported.parser}:`)) ||
    metadata?.sourceFlagged !== false || reported.flagged !== false ||
    !record(completion) || completion.scope !== 'object_card' || !record(completion.actualCompletion)) return;
  const actual = completion.actualCompletion;
  if (!record(actual.provenance) || actual.provenance.locator !== 'json:$.data.basicData.act_date' ||
    actual.provenance.sourceUrl !== `https://api.homeportal.kz/api/v1/objects-detail/${objectId}`) return;
  return { objectId, reported, actual, provenance: actual.provenance };
}

/** Reuse this capture's native Almaty-day, numbered, unflagged whole-card interpretation, not its date alone. */
function nativeHomeportalCommissioned(selected: AdmittedOfferSource, facts: readonly SourceFact[]): boolean {
  const native = nativeHomeportalCompletion(selected);
  if (!native || native.reported.stage !== 'commissioned') return false;
  const { actual, reported } = native;
  const number = typeof reported.actNumber === 'string' || typeof reported.actNumber === 'number' && Number.isFinite(reported.actNumber)
    ? String(reported.actNumber).trim() : '';
  if (!number || actual.state !== 'present' || actual.precision !== 'day' || typeof actual.raw !== 'string') return false;
  return !!quotedSourceFact(selected, facts, 'basicData.act_number', number) &&
    !!quotedSourceFact(selected, facts, 'commissioning_act_date', actual.raw.trim());
}

/** Service rule6069 is not a source assertion about an act or the physical construction stage. */
function nativeHomeportalNotCommissioned(selected: AdmittedOfferSource, facts: readonly SourceFact[]) {
  const native = nativeHomeportalCompletion(selected);
  if (!native) return;
  const { actual, provenance, reported } = native;
  const empty = actual.state === 'absent' && (actual.raw === null && provenance.quote === 'null' ||
    typeof actual.raw === 'string' && !actual.raw.trim() && provenance.quote === actual.raw);
  // A missing field in a successfully parsed basicData object is distinct from an unavailable lookup.
  const omitted = actual.state === 'unavailable' && actual.raw === null && !Object.hasOwn(provenance, 'quote');
  if ((!empty && !omitted) || actual.value !== null || actual.precision !== null || typeof reported.title !== 'string') return;
  const fact = quotedSourceFact(selected, facts, 'basicData.name', reported.title);
  if (!fact || facts.some(fact => fact.materialVersionId === selected.version.id && fact.sourceVersionId === selected.source.id &&
    fact.key === 'commissioning_act_date')) return;
  return { selected, fact, objectId: native.objectId, actual: { state: actual.state, raw: actual.raw, value: null, precision: null,
    provenance: { sourceUrl: provenance.sourceUrl, locator: provenance.locator,
      ...(Object.hasOwn(provenance, 'quote') ? { quote: provenance.quote } : {}) } } };
}

/** A retained current catalogue can assert completion for its whole selected scope or identified parts. */
function nativeCatalogueCommissionedScopes(selected: AdmittedOfferSource): SourceVersionInput['scope'][] {
  const catalogue = selected.version.metadata?.nativeCatalogue;
  if (!['public-web', 'public-web-search'].includes(selected.material.sourceId) || selected.material.currentVersionId !== selected.version.id ||
    !isNativeHousingCatalogueCard(selected.source.sourceUrl ?? '', catalogue) || !record(catalogue)) return [];
  const provenance = catalogue.provenance;
  if (!record(provenance) || provenance.sourceUrl !== selected.source.sourceUrl) return [];
  const scopes: SourceVersionInput['scope'][] = typeof catalogue.status === 'string' &&
    /^(?:сдан(?:а|о|ы)?(?:\s+в эксплуатацию)?|построен(?:а|о|ы)?)$/iu.test(catalogue.status.trim())
    ? [selected.source.scope] : [];
  if (Array.isArray(catalogue.parts)) for (const rawPart of catalogue.parts) {
    if (!record(rawPart) || typeof rawPart.status !== 'string' ||
      !(/^(?:сдан(?:а|о|ы)?(?:\s+в эксплуатацию)?|построен(?:а|о|ы)?)$/iu.test(rawPart.status.trim()) ||
        rawPart.status.trim().toLowerCase() === 'ready' && record(rawPart.statusProvenance) &&
          rawPart.statusProvenance.quote === rawPart.status &&
          rawPart.statusProvenance.sourceUrl === selected.source.sourceUrl) ||
      !record(rawPart.provenance) || rawPart.provenance.sourceUrl !== selected.source.sourceUrl ||
      typeof rawPart.sourcePartId !== 'string' || !rawPart.sourcePartId.trim()) continue;
    const id = `${selected.source.scope.projectId}-part-${createHash('sha256')
      .update(`${String(catalogue.provider)}:${rawPart.sourcePartId.trim()}`).digest('hex').slice(0, 16)}`;
    if (selected.source.scope.partIds.length && !selected.source.scope.partIds.includes(id)) continue;
    scopes.push({ projectId: selected.source.scope.projectId, partIds: [id], companyBins: [] });
  }
  return scopes;
}

/** Scopes overlap when either covers the whole project or names at least one common part. */
function scopesOverlap(left: SourceVersionInput['scope'], right: SourceVersionInput['scope']): boolean {
  return left.projectId === right.projectId &&
    (!left.partIds.length || !right.partIds.length || left.partIds.some(id => right.partIds.includes(id)));
}

/** Explicit current completion claims conflict with the date-absence inference. */
function scopesConflict(left: SourceVersionInput['scope'], right: SourceVersionInput['scope']): boolean {
  return coversScope([left], right) || coversScope([right], left);
}

export type SelectedCommissioningClaim = { scope: SourceVersionInput['scope']; materialId: string; materialVersionId: string;
  sourceVersionId: string; sourceUrl: string | null; publishedAt: string | null; evidence: EvidenceCitation[];
  provenance: { kind: 'homeportal_act' | 'krisha_state' | 'native_catalogue'; key: string } };

/** Returns only commissioning claims already accepted by the native selected-capture checks above. */
export function selectedCommissioningClaims(input: { selected: SelectedOfferSource[]; projects: Project[];
  evidence: EvidenceFragment[]; sourceFacts: SourceFact[]; readingContexts: SourceReadingContext[] }): SelectedCommissioningClaim[] {
  const admitted = input.selected.flatMap(selected => {
    const fragments = admittedOfferSource(selected, input.projects, input.evidence, input.readingContexts);
    return fragments.length ? [{ ...selected, fragments }] : [];
  });
  const claims: SelectedCommissioningClaim[] = [];
  const add = (selected: AdmittedOfferSource, scope: SourceVersionInput['scope'], evidence: EvidenceCitation[],
    provenance: SelectedCommissioningClaim['provenance']) => {
    if (selected.material.rights !== 'public') return;
    const publicEvidence = evidence.filter(citation => citation.sourceVersionId === selected.source.id &&
      selected.fragments.some(fragment => fragment.id === citation.evidenceId &&
        fragment.sourceVersionId === citation.sourceVersionId && Number.isInteger(citation.start) &&
        Number.isInteger(citation.end) && citation.start >= 0 && citation.end > citation.start &&
        citation.end <= fragment.text.length && fragment.text.slice(citation.start, citation.end) === citation.quote) &&
      selected.version.fragments.some(fragment => fragment.public && fragment.id === citation.evidenceId &&
        fragment.sourceVersionId === citation.sourceVersionId && fragment.text.slice(citation.start, citation.end) === citation.quote));
    if (!publicEvidence.length) return;
    claims.push({ scope, materialId: selected.material.id, materialVersionId: selected.version.id,
      sourceVersionId: selected.source.id, sourceUrl: selected.source.sourceUrl, publishedAt: selected.source.publishedAt,
      evidence: publicEvidence, provenance });
  };
  for (const selected of admitted) {
    if (nativeHomeportalCommissioned(selected, input.sourceFacts)) {
      const native = nativeHomeportalCompletion(selected)!;
      const number = String(native.reported.actNumber).trim();
      const rawDate = native.actual.raw;
      const date = typeof rawDate === 'string' ? rawDate.trim() : '';
      const facts = [quotedSourceFact(selected, input.sourceFacts, 'basicData.act_number', number),
        quotedSourceFact(selected, input.sourceFacts, 'commissioning_act_date', date)].filter((fact): fact is SourceFact => !!fact);
      if (number && date) add(selected, selected.source.scope, facts.flatMap(fact => fact.evidence),
        { kind: 'homeportal_act', key: 'basicData.act_number+commissioning_act_date' });
    }
    if (selected.material.sourceId === 'krisha-projects' && selected.version.metadata?.nativeIdentityVerified === true) {
      const reported = selected.version.metadata.sourceReported;
      if (record(reported) && typeof reported.stateText === 'string') {
        const fact = quotedSourceFact(selected, input.sourceFacts, 'stateText', reported.stateText);
        if (fact?.value === 'Сдан в эксплуатацию') add(selected, fact.scope, fact.evidence,
          { kind: 'krisha_state', key: 'stateText' });
      }
    }
    const catalogue = selected.version.metadata?.nativeCatalogue;
    const catalogueScopes = nativeCatalogueCommissionedScopes(selected);
    if (record(catalogue) && typeof catalogue.status === 'string' &&
      catalogueScopes.some(scope => sameProjectScope(scope, selected.source.scope))) {
      const fragment = selected.fragments.find(item => item.text.includes(catalogue.status as string));
      if (fragment) {
        const start = fragment.text.indexOf(catalogue.status);
        add(selected, selected.source.scope, [{ evidenceId: fragment.id, sourceVersionId: fragment.sourceVersionId,
          quote: catalogue.status, start, end: start + catalogue.status.length }],
        { kind: 'native_catalogue', key: 'nativeCatalogue.status' });
      }
    }
    if (record(catalogue) && Array.isArray(catalogue.parts)) for (const part of catalogue.parts) {
      if (!record(part) || typeof part.status !== 'string' || typeof part.sourcePartId !== 'string') continue;
      const partId = `${selected.source.scope.projectId}-part-${createHash('sha256')
        .update(`${String(catalogue.provider)}:${part.sourcePartId.trim()}`).digest('hex').slice(0, 16)}`;
      const partScope = catalogueScopes.find(scope => scope.partIds.length === 1 && scope.partIds[0] === partId);
      const fragment = selected.fragments.find(item => item.text.includes(part.status as string));
      if (!partScope || !fragment) continue;
      const start = fragment.text.indexOf(part.status);
      add(selected, partScope, [{ evidenceId: fragment.id, sourceVersionId: fragment.sourceVersionId,
        quote: part.status, start, end: start + part.status.length }], { kind: 'native_catalogue', key: 'nativeCatalogue.parts.status' });
    }
  }
  return claims;
}

function reportCommissioningScopes(reports: readonly AnalysisReport[], admitted: readonly AdmittedOfferSource[],
  projects: readonly Project[]): SourceVersionInput['scope'][] {
  const result: SourceVersionInput['scope'][] = [];
  for (const report of reports) {
    if (report.subject.type !== 'material' ||
      !admitted.some(source => source.material.id === report.subject.id)) continue;
    for (const finding of report.findings) {
      const observation = finding.constructionObservation;
      if (!['source_fact', 'author_claim'].includes(finding.type) || finding.subject.type !== 'material' ||
        finding.subject.id !== report.subject.id || observation?.state !== 'commissioned' ||
        observation.temporal !== 'current_at_source_date' ||
        finding.scope.projectId === null || !finding.evidence.length) continue;
      const project = projects.find(candidate => candidate.id === finding.scope.projectId);
      if (!project || new Set(finding.scope.partIds).size !== finding.scope.partIds.length ||
        finding.scope.partIds.some(id => !project.parts.some(part => part.id === id))) continue;
      if (observation.extent === 'whole_project' && finding.scope.partIds.length ||
        observation.extent === 'part_set' && !finding.scope.partIds.length) continue;
      const scope = { projectId: finding.scope.projectId, partIds: finding.scope.partIds, companyBins: [] };
      const exact = finding.evidence.every(citation => admitted.some(source => source.material.rights === 'public' &&
        report.source_versions.includes(source.source.id) && citation.sourceVersionId === source.source.id &&
        sourceScopeIssues(finding.scope, source.source).length === 0 && Number.isInteger(citation.start) &&
        Number.isInteger(citation.end) && citation.start >= 0 && citation.end > citation.start &&
        source.version.fragments.some(fragment => fragment.public && fragment.id === citation.evidenceId &&
          fragment.sourceVersionId === citation.sourceVersionId && citation.end <= fragment.text.length &&
          fragment.text.slice(citation.start, citation.end) === citation.quote)));
      if (exact) result.push(scope);
    }
  }
  return result;
}



/** A catalogue is not an advertisement; its separately quoted payment terms can still prove an offer. */
function nativeCataloguePaymentOffer(selected: AdmittedOfferSource, facts: readonly SourceFact[],
  stage: AdmittedOfferSource['source']['scope'] | undefined, commissionedScopes: readonly SourceVersionInput['scope'][]): VerifiedRiskFact | undefined {
  if (!stage || selected.material.sourceId !== 'krisha-projects' || krishaHousingPageKind(selected.material.url) !== 'catalogue' ||
    !sameProjectScope(stage, selected.source.scope) ||
    commissionedScopes.some(scope => scopesOverlap(scope, selected.source.scope))) return;
  const reported = selected.version.metadata?.sourceReported;
  if (!record(reported) || !['Строящийся', 'Приостановлен'].includes(String(reported.stateText))) return;
  const payment = facts.find(fact => fact.key === 'payment_offer' && findDirectPaymentOffer(fact.value) &&
    quotedSourceFact(selected, [fact], 'payment_offer', fact.value));
  if (!payment) return;
  return { factor: 'R2', state: 'confirmed', criterion: RISK_CRITERIA.R2, verifiedBy: 'deterministic',
    scope: selected.source.scope, evidence: payment.evidence,
    explanation: 'В сохранённых условиях каталога прямо указано внесение первоначального взноса и оплата остатка после сдачи объекта. Каталожная карточка не считается объявлением; учитываются только явно указанные условия платежа.',
    details: { verificationMethod: 'selected_native_catalogue_payment_terms_v1', materialId: selected.material.id,
      materialVersionId: selected.version.id, sourceVersionId: selected.source.id,
      extractionVersion: selected.version.extractionVersion, rawHash: selected.version.rawHash,
      sourceUrl: selected.source.sourceUrl, nativeStage: reported.stateText } };
}

export function deriveSelectedOfferFactors(input: { selected: SelectedOfferSource[]; projects: Project[];
  evidence: EvidenceFragment[]; sourceFacts: SourceFact[]; readingContexts: SourceReadingContext[]; materialReports?: AnalysisReport[];
  advertisingFacts?: readonly VerifiedRiskFact[] }): VerifiedRiskFact[] {
  const admitted = input.selected.flatMap(selected => {
    const fragments = admittedOfferSource(selected, input.projects, input.evidence, input.readingContexts);
    return fragments.length ? [{ ...selected, fragments }] : [];
  });
  const nativeStages = admitted.flatMap(selected => {
    if (selected.material.sourceId !== 'krisha-projects') return [];
    const reported = selected.version.metadata?.sourceReported;
    if (!record(reported) || typeof reported.stateText !== 'string') return [];
    const fact = quotedSourceFact(selected, input.sourceFacts, 'stateText', reported.stateText);
    return fact ? [{ selected, fact }] : [];
  });
  const officialCommissionedScopes = admitted.filter(selected => nativeHomeportalCommissioned(selected, input.sourceFacts))
    .map(selected => selected.source.scope);
  const catalogueCommissionedScopes = admitted.flatMap(nativeCatalogueCommissionedScopes);
  const explicitStageScopes = catalogueCommissionedScopes;
  const commissionedScopes = [...officialCommissionedScopes,
    ...nativeStages.filter(stage => stage.fact.value === 'Сдан в эксплуатацию').map(stage => stage.fact.scope),
    ...catalogueCommissionedScopes];
  const serviceStages = admitted.flatMap(selected => {
    const stage = nativeHomeportalNotCommissioned(selected, input.sourceFacts);
    return stage && !explicitStageScopes.some(scope => scope.projectId === selected.source.scope.projectId &&
      (!scope.partIds.length || sameProjectScope(scope, selected.source.scope))) ? [stage] : [];
  });
  const ads = admitted.filter(selected => !krishaHousingPageKind(selected.material.url) &&
    (selected.material.kind === 'advertisement' || !isNativeHousingCatalogueCard(selected.source.sourceUrl ?? '', selected.version.metadata?.nativeCatalogue)
      && input.advertisingFacts?.some(fact => {
        const claim = fact.details?.advertisingClaim;
        return fact.factor === 'R3' && fact.state === 'confirmed' && fact.verifiedBy === 'deterministic'
          && fact.criterion === RISK_CRITERIA.R3 && fact.details?.verificationMethod === 'micro_selected_advertising_stage_v1'
          && sameProjectScope(fact.scope, selected.source.scope) && record(claim)
          && selected.material.currentVersionId === selected.version.id
          && claim.materialId === selected.material.id && claim.materialVersionId === selected.version.id
          && claim.sourceVersionId === selected.source.id && claim.rawHash === selected.version.rawHash
          && fact.evidence.some(citation => citation.sourceVersionId === selected.source.id
            && Number.isInteger(citation.start) && Number.isInteger(citation.end) && citation.start >= 0 && citation.end > citation.start
            && selected.fragments.some(fragment => fragment.id === citation.evidenceId && citation.end <= fragment.text.length
              && fragment.text.slice(citation.start, citation.end) === citation.quote));
      })))
    .sort((left, right) => Number(left.material.sourceId === 'krisha-projects') - Number(right.material.sourceId === 'krisha-projects') ||
      left.material.id.localeCompare(right.material.id));
  const reportCommissionedScopes = reportCommissioningScopes(input.materialReports ?? [], admitted, input.projects);
  const factors: VerifiedRiskFact[] = [];
  // Payment is independent of construction stage and must survive a selected commissioning capture.
  for (const ad of ads) {
    const payment = deriveVerifiedOfferFactors({ materialKind: 'advertisement', projectStage: 'unknown', bindingVerified: true,
      scope: ad.source.scope, fragments: ad.fragments }).find(fact => fact.factor === 'R2');
    if (payment) { factors.push(payment); break; }
  }
  if (!factors.some(factor => factor.factor === 'R2')) {
    for (const listing of admitted) {
      const uncommissionedScope = ![...commissionedScopes, ...reportCommissionedScopes].some(scope => scopesOverlap(scope, listing.source.scope)) &&
        (serviceStages.some(stage => sameProjectScope(stage.selected.source.scope, listing.source.scope)) ||
          nativeStages.some(stage => ['Строящийся', 'Приостановлен'].includes(stage.fact.value) &&
            sameProjectScope(stage.fact.scope, listing.source.scope)));
      const nativeStage = nativeStages.find(stage => ['Строящийся', 'Приостановлен'].includes(stage.fact.value) &&
        sameProjectScope(stage.fact.scope, listing.source.scope));
      const explicitTerms = nativeCataloguePaymentOffer(listing, input.sourceFacts, nativeStage?.fact.scope,
        [...commissionedScopes, ...reportCommissionedScopes]);
      if (explicitTerms) { factors.push(explicitTerms); break; }
      const materialUrl = listing.material.url;
      const selectedSourceUrl = listing.source.sourceUrl;
      if (typeof materialUrl !== 'string' || typeof selectedSourceUrl !== 'string') continue;
      const saleListing = listing.version.metadata?.saleListing;
      const sourceUrlMatches = record(saleListing) && typeof saleListing.sourceUrl === 'string'
        && canonicalUrl(saleListing.sourceUrl) === canonicalUrl(selectedSourceUrl);
      const sale = deriveNativeApartmentSaleOffer({
        uncommissionedScope,
        materialId: listing.material.id,
        materialVersionId: listing.version.id,
        materialUrl,
        selectedSourceUrl,
        sourceUrlMatches,
        nativeSale: listing.version.metadata?.krishaSale,
        listing: saleListing,
        scope: listing.source.scope,
        fragments: listing.fragments,
      });
      if (sale) { factors.push(sale); break; }
    }
  }
  for (const ad of ads) {
    const nativeStage = nativeStages.find(stage => sameProjectScope(stage.fact.scope, ad.source.scope) &&
      ['Строящийся', 'Приостановлен'].includes(stage.fact.value));
    const serviceStage = serviceStages.find(stage => sameProjectScope(stage.selected.source.scope, ad.source.scope));
    if (coversScope(officialCommissionedScopes, ad.source.scope)) continue;
    if (!serviceStage && coversScope(commissionedScopes, ad.source.scope) &&
      !(nativeStage && coversScope(catalogueCommissionedScopes, ad.source.scope))) continue;
    const native = serviceStage ?? nativeStage;
    const socialEvidence = retainedSocialConstruction(ad, input.projects);
    if (!native && socialEvidence.length) {
      const factor = deriveVerifiedOfferFactors({ materialKind: 'advertisement', projectStage: 'construction', bindingVerified: true,
        scope: ad.source.scope, fragments: ad.fragments }).find(fact => fact.factor === 'R3');
      if (factor) {
        factor.evidence = socialEvidence;
        factor.explanation = 'Сохранена реклама жилья издателя, связанного с тем же подтверждённым проектом; в проверенной публикации сообщается о продолжающихся строительных работах. Это заявление издателя, не утверждение о завершении или вводе всего проекта.';
        factor.details = { ...factor.details, verificationMethod: 'selected_social_promotion_construction_status_v1',
          statusClaim: { materialId: ad.material.id, materialVersionId: ad.version.id, sourceVersionId: ad.source.id,
            rawHash: ad.version.rawHash, sourceUrl: ad.source.sourceUrl, evidence: socialEvidence } };
        factors.push(factor);
        break;
      }
    }
    if (!native) continue;
    // Native registry metadata proves neither an apartment offer nor the publisher's sales language.
    const nativePublisher = ad.material.sourceId === 'meta-ads'
      ? nativeAdPublisherEvidence(ad.material, ad.version, input.readingContexts.find(reading => reading.materialId === ad.material.id && reading.materialVersionId === ad.version.id)) : undefined;
    const nativeOffer = nativePublisher && findDirectHousingOffer(nativePublisher.text);
    if (ad.material.sourceId === 'meta-ads' && (!nativePublisher || !nativeOffer ||
      !ad.fragments.some(fragment => fragment.id === nativePublisher.id))) continue;
    const factor = deriveVerifiedOfferFactors({ materialKind: 'advertisement', projectStage: serviceStage ? 'not_commissioned' : 'construction', bindingVerified: true,
      scope: ad.source.scope, fragments: nativePublisher ? [nativePublisher] : ad.fragments }).find(fact => fact.factor === 'R3');
    if (!factor) continue;
    if (nativePublisher && nativeOffer) factor.evidence = [{ evidenceId: nativePublisher.id,
      sourceVersionId: nativePublisher.sourceVersionId, ...nativeOffer }];
    for (const citation of native.fact.evidence) if (!factor.evidence.some(previous =>
      previous.evidenceId === citation.evidenceId && previous.start === citation.start && previous.end === citation.end)) factor.evidence.push(citation);
    factor.explanation = serviceStage
      ? 'Сохранена реклама жилья. По правилу сервиса: фактическая дата сдачи в КЖК не указана; объект для оценки считается не сданным. Это интерпретация сервиса по выбранной записи КЖК, не документ о вводе и не утверждение о физическом ходе строительства.'
      : 'Сохранена реклама жилья; выбранная карточка Krisha относит тот же объект к строящимся или приостановленным. Это заявление рекламного источника, а не независимое официальное подтверждение стадии.';
    factor.details = { ...factor.details, verificationMethod: serviceStage ? 'selected_khc_missing_actual_completion_6069' : 'selected_native_advertising_stage_v1',
      stageClaim: { materialId: native.selected.material.id, materialVersionId: native.selected.version.id,
        sourceVersionId: native.selected.source.id, extractionVersion: native.selected.version.extractionVersion,
        rawHash: native.selected.version.rawHash, sourceUrl: native.selected.source.sourceUrl,
        ...(serviceStage ? { objectId: serviceStage.objectId, status: 'not_commissioned', origin: 'service_rule_6069',
          actualCompletion: serviceStage.actual } : { stateText: native.fact.value }) } };
    factors.push(factor);
    break;
  }
  return factors;
}
