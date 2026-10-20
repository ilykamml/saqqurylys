import { matchSourceTarget, projectSearchName } from './entity-match.js';
import { legalNameKey } from './legal-identity.js';
import type { Provenance, SourceIdentityMatch, SourceTarget } from './types.js';
import { isNativeHousingCatalogueCard } from './adapters/project-page-facts.js';

/** A source's own native catalogue may prove whole-complex affiliation, never a part's facts for another part. */
export function nativeCatalogueProjectAffiliation(input: {
  target: SourceTarget; sourceUrl: string; catalogue: unknown;
}): SourceIdentityMatch | undefined {
  const { target, sourceUrl, catalogue } = input;
  if (target.projectScope !== 'whole_complex' || !target.projectId || !target.projectName || !target.city
    || !target.developerNames?.length || phase.test(target.projectName) || !isNativeHousingCatalogueCard(sourceUrl, catalogue)
    || !catalogue || typeof catalogue !== 'object' || Array.isArray(catalogue)) return undefined;
  const card = catalogue as { name?: unknown; city?: unknown; developers?: unknown; sourceUrl?: unknown;
    nameProvenance?: Provenance; cityProvenance?: Provenance; developerProvenance?: Provenance[] };
  if (typeof card.name !== 'string' || !Array.isArray(card.developers) || card.sourceUrl !== sourceUrl
    || card.nameProvenance?.sourceUrl !== sourceUrl || card.nameProvenance.quote !== card.name
    || !Array.isArray(card.developerProvenance)) return undefined;
  const name = card.nameProvenance;
  const city = typeof card.city === 'string' && card.cityProvenance?.sourceUrl === sourceUrl
    && card.cityProvenance.quote === card.city ? card.cityProvenance.quote : '';
  const cityMatch = matchSourceTarget(`${name.quote}\n${city}`, { ...target, address: undefined }, sourceUrl);
  if (cityMatch.status !== 'matched' || cityMatch.subject?.type !== 'project') return undefined;
  const developers = card.developers.filter((value): value is string => typeof value === 'string')
    .map(value => legalNameKey(value).replace(/^too\s+/u, ''));
  const developerProofs = card.developerProvenance.filter(proof => proof?.sourceUrl === sourceUrl
    && typeof proof.quote === 'string' && developers.includes(legalNameKey(proof.quote).replace(/^too\s+/u, '')));
  if (!target.developerNames.some(targetName => developers.includes(legalNameKey(targetName).replace(/^too\s+/u, '')))
    || !developerProofs.length) return undefined;
  return { ...cityMatch, evidence: [name, ...developerProofs], reasons: [...cityMatch.reasons,
    'Exact own native housing-card name, city and developer corroborate generic whole-complex affiliation; part facts remain source-scoped.'] };
}

export interface ProjectLocationWitness {
  projectId: string;
  address: string;
  documentIdentifier: string;
  scope: 'project_media_only';
  sources: { materialId: string; sourceId: string; sourceVersionId: string; rawHash: string; evidence: Provenance[] }[];
}

export interface ProjectLocationSource {
  materialId: string; sourceId: string; sourceVersionId: string; rawHash: string;
  sourceRawHash: string; sourceUrl: string; enabled: boolean; status: string;
  current: boolean; wholeProjectLink: boolean; manual: boolean;
  provenance: Provenance[];
}

const phase = /(?:очеред[ьи]|этап|корпус|блок|строение|пятно|участок)\s*(?:№\s*)?(?:\d|[IVX])|\d+\s*[-–—]?\s*(?:я|ая|й|ый)?\s*(?:очеред[ьи]|этап)/iu;
const key = (value: string) => projectSearchName(value).normalize('NFKC').toLowerCase().replace(/ё/gu, 'е').replace(/[^\p{L}\p{N}]/gu, '');

/** Only independently acquired native/card fields can create this bounded bridge. */
export function deriveProjectLocationWitnesses(target: SourceTarget, input: ProjectLocationSource[]): ProjectLocationWitness[] {
  if (!target.projectId || !target.projectName || !target.city || !target.address || phase.test(target.projectName)) return [];
  const sources = input.filter(source => source.enabled && source.status === 'available' && source.current && source.wholeProjectLink && !source.manual
    && /^[a-f0-9]{64}$/u.test(source.rawHash) && source.rawHash === source.sourceRawHash)
    .map(source => ({ ...source, provenance: source.provenance.filter(proof => proof.sourceUrl === source.sourceUrl) }));
  const native = sources.filter(source => ['homeportal-search', 'homeportal-detail'].includes(source.sourceId)
    && /^https:\/\/api\.homeportal\.kz\/api\/v1\/objects-detail\/\d+$/u.test(source.sourceUrl));
  const result: ProjectLocationWitness[] = [];
  for (const card of sources.filter(source => source.sourceId === 'krisha-projects' && /^https:\/\/krisha\.kz\/complex\/show\//u.test(source.sourceUrl))) {
    const field = (name: string) => card.provenance.find(proof => proof.locator === `json:window.data.complex.${name}` && proof.quote?.trim());
    const name = field('name'), city = field('region'), address = field('address');
    if (!name?.quote || !city?.quote || !address?.quote || ![target.projectName, ...(target.projectAliases ?? [])].some(value => key(value) === key(name.quote!))) continue;
    if (matchSourceTarget(`${name.quote}\n${city.quote}`, { ...target, address: undefined }, card.sourceUrl).subject?.type !== 'project') continue;
    for (const permit of card.provenance.filter(proof => /^html:\.complex-docs \.complex-docs__list-item:\d+$/u.test(proof.locator) && /Разрешение\s+МИО/iu.test(proof.quote ?? ''))) {
      for (const match of (permit.quote ?? '').matchAll(/\bKZ[A-Z0-9]{10,30}\b/gu)) for (const origin of native) {
        const id = match[0];
        const number = origin.provenance.find(proof => proof.locator === 'json:$.data.basicData.warranty_number' && proof.quote?.trim() === id);
        const ownName = origin.provenance.find(proof => proof.locator === 'json:$.data.basicData.name');
        const ownAddress = origin.provenance.find(proof => proof.locator === 'json:$.data.basicData.address');
        const authority = origin.provenance.find(proof => proof.locator === 'json:$.data.basicData.authority.name' && /^Разрешение\s+МИО$/iu.test(proof.quote?.trim() ?? ''));
        if (!number || !authority || !ownName?.quote || !ownAddress?.quote || key(ownName.quote) !== key(target.projectName)) continue;
        const exact = matchSourceTarget(ownAddress.quote, { ...target, projectName: undefined, projectAliases: [] }, origin.sourceUrl);
        if (exact.status !== 'matched' || exact.subject?.type !== 'project') continue;
        result.push({ projectId: target.projectId, address: address.quote, documentIdentifier: id, scope: 'project_media_only',
          sources: [
            { materialId: origin.materialId, sourceId: origin.sourceId, sourceVersionId: origin.sourceVersionId,
              rawHash: origin.rawHash, evidence: [ownName, ownAddress, number, authority] },
            { materialId: card.materialId, sourceId: card.sourceId, sourceVersionId: card.sourceVersionId,
              rawHash: card.rawHash, evidence: [name, city, address, permit] },
          ] });
      }
    }
  }
  return result;
}

/** Shared precheck/final-association address policy; matchSourceTarget itself is unchanged. */
export function matchProjectLocation(text: string, target: SourceTarget, url: string,
  witnesses: ProjectLocationWitness[] = [], context: 'record' | 'publication' = 'publication'): SourceIdentityMatch {
  const identity = matchSourceTarget(text, target, url, context);
  if (identity.status !== 'matched' || identity.subject?.type !== 'project' || !target.address) return identity;
  const exact = matchSourceTarget(text, { ...target, projectName: undefined, projectAliases: [] }, url, context);
  if (exact.status === 'matched' && exact.subject?.type === 'project') return identity;
  if (!phase.test(target.projectName ?? '')) for (const witness of witnesses.filter(value => value.projectId === target.projectId && value.scope === 'project_media_only')) {
    const named = matchSourceTarget(text, { ...target, address: undefined }, url, context);
    const located = matchSourceTarget(text, { ...target, address: witness.address, projectName: undefined, projectAliases: [] }, url, context);
    const own = legalNameKey(text);
    const developer = (target.developerNames ?? []).some(name => {
      // Native catalogue names also spell the Kazakhstan legal form with Latin letters.
      const value = legalNameKey(name).replace(/^too\s+/u, '');
      return value.length > 2 && ` ${own} `.includes(` ${value} `);
    });
    if (named.status !== 'matched' || named.subject?.type !== 'project' || located.status !== 'matched' || located.subject?.type !== 'project' || !developer) continue;
    return { ...identity, evidence: [...identity.evidence, ...located.evidence, ...witness.sources.flatMap(source => source.evidence)],
      reasons: [...identity.reasons, 'project_media_only: independently corroborated exact project document and source-reported location; no phase, building, legal or status equivalence.'] };
  }
  return { ...identity, status: 'ambiguous', subject: null, reasons: [...identity.reasons,
    'Known target street/house lacks independent source-side corroboration; the material remains a candidate.'] };
}

export function isProjectMediaOnly(identity: SourceIdentityMatch | undefined): boolean {
  return identity?.reasons.some(reason => reason.startsWith('project_media_only:')) ?? false;
}
