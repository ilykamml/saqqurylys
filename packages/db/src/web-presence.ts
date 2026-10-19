import { getActiveDatasetSql } from '../../config/src/index.js';
import { getPool } from './client.js';
import { legalNameKey } from '../../connectors/src/legal-identity.js';
import { validatePublicUrl } from '../../connectors/src/http.js';
import { extractSocialProfiles, type SocialProfile } from '../../connectors/src/social-profiles.js';
import type { Provenance, SourceTarget } from '../../connectors/src/types.js';
import type { NativeProjectContact } from '../../connectors/src/project-contact.js';
import { loadProjectLocationWitnesses } from './project-location-witness.js';
import type { ProjectLocationWitness } from '../../connectors/src/project-location.js';

export interface TargetWebPresence {
  domains: string[]; socialProfiles: SocialProfile[]; websiteUrls: string[]; documentIdentifiers: string[]; nativeProjectContacts?: NativeProjectContact[];
  websiteCandidates?: { url: string; provenance: Provenance; sourceId: string; sourceVersionId: string; rawHash: string }[];
  projectLocationWitnesses?: ProjectLocationWitness[];
  /** Current first-party website references; the immutable capture must still prove the exact outbound profile link. */
  socialProfileSources?: { profile: SocialProfile; subject: { type: 'project' | 'company'; id: string };
    sourceVersionId: string; rawHash: string; pageReview: unknown }[];
}

/** Reuse current, confirmed website sources for this subject; an article about it is not website ownership. */
export async function loadTargetWebPresence(target: SourceTarget): Promise<TargetWebPresence> {
  const names = new Set((target.developerNames ?? []).map(legalNameKey).filter(Boolean));
  const companyIds = [...new Set([...(target.companyId ? [target.companyId] : []),
    ...(target.projectId ? (target.companies ?? []).filter(company => company.names.some(name => names.has(legalNameKey(name)))).map(company => company.id) : [])])];
  if (!target.projectId && !companyIds.length) return { domains: [], socialProfiles: [], websiteUrls: [], documentIdentifiers: [] };
  const rows = await getPool().query<{ url: string; domains: unknown; links: unknown; proof: unknown; raw_hash: string; text_content: string;
    source_id: string; source_version_id: string; source_url: string; extraction_version: string; manual: boolean | null;
    subject_type: 'project' | 'company'; subject_id: string; page_review: unknown;
    native_project_eligible: boolean | null; native_contacts: unknown; native_website: unknown; source_city: unknown }>(`
    SELECT DISTINCT m.id,m.url,m.source_id,sv.id AS source_version_id,sv.payload#>>'{metadata,provenance,0,sourceUrl}' AS source_url,
      s.payload->'config'->'confirmedDomains' AS domains,v.payload->'metadata'->'links' AS links,
      v.payload->'metadata'->'websitePresence' AS proof,v.payload->>'rawHash' AS raw_hash,v.text_content,
      l.subject_type,l.subject_id,v.payload#>'{metadata,pageReview}' AS page_review,
      v.payload->>'extractionVersion' AS extraction_version,sv.payload#>>'{metadata,manual}'='true' AS manual,
      v.payload#>'{metadata,nativeProjectContacts}' AS native_contacts,v.payload#>'{metadata,nativeProjectWebsite}' AS native_website,
      v.payload#>'{metadata,sourceCity}' AS source_city,
      (l.subject_type='project' AND l.subject_id=$1 AND cardinality(l.part_ids)=0
        AND p.identity_status='confirmed' AND p.redirected_to IS NULL AND city.parent_id=p.region_id
        AND v.payload#>>'{metadata,sourceCity,id}'=city.payload#>>'{externalIds,homeportal-search}'
        AND (region.payload#>>'{externalIds,homeportal-search}' IS NULL
          OR v.payload#>>'{metadata,sourceRegion,id}'=region.payload#>>'{externalIds,homeportal-search}')) AS native_project_eligible
    FROM material_links l JOIN materials m ON m.id=l.material_id
    JOIN material_versions v ON v.id=m.current_version_id
    JOIN source_versions sv ON sv.id=v.source_version_id AND sv.source_id=m.source_id
    JOIN sources s ON s.id=m.source_id
    LEFT JOIN projects p ON p.id=$1 LEFT JOIN regions city ON city.id=p.city_id LEFT JOIN regions region ON region.id=p.region_id
    WHERE m.dataset=${getActiveDatasetSql()} AND l.confirmed AND sv.status='available' AND s.enabled
      AND (l.valid_from IS NULL OR l.valid_from<=CURRENT_DATE) AND (l.valid_to IS NULL OR l.valid_to>=CURRENT_DATE)
      AND v.extraction_status IN ('ready','partial')
      AND ((l.subject_type='project' AND l.subject_id=$1) OR (l.subject_type='company' AND l.subject_id=ANY($2::text[])))
      AND (jsonb_typeof(s.payload->'config'->'confirmedDomains')='array'
        OR v.payload->'metadata'->'websitePresence' IS NOT NULL
        OR m.source_id IN ('homeportal-search','homeportal-detail','public-web-search','project-documents'))
    ORDER BY m.id LIMIT 200`, [target.projectId ?? null, companyIds]);
  const nativeProjectContacts: NativeProjectContact[] = [];
  const websiteCandidates: NonNullable<TargetWebPresence['websiteCandidates']> = [];
  for (const row of rows.rows) {
    if (!target.projectId || !row.native_project_eligible || row.manual || !/^homeportal-json-(?:5|6|7)(?=:|$)/u.test(row.extraction_version)
      || !['homeportal-search','homeportal-detail'].includes(row.source_id) || !/^[a-f0-9]{64}$/u.test(row.raw_hash)) continue;
    try {
      const origin = validatePublicUrl(row.source_url);
      if (origin.origin !== 'https://api.homeportal.kz' || !/^\/api\/v1\/objects-detail\/\d+$/u.test(origin.pathname)) continue;
      const city = row.source_city && typeof row.source_city === 'object' && !Array.isArray(row.source_city) ? row.source_city as Record<string,unknown> : {};
      const cityNames = ['name_ru','name_kz','name_en'].flatMap(key => typeof city[key] === 'string' && city[key] ? [city[key] as string] : []);
      for (const value of Array.isArray(row.native_contacts) ? row.native_contacts.slice(0,4) : []) {
        if (!value || typeof value !== 'object' || typeof value.hash !== 'string' || !/^[a-f0-9]{64}$/u.test(value.hash)
          || typeof value.locator !== 'string' || !/^json:\$\.data\.(?:basicData|companyData)\.developerData\.phone$/u.test(value.locator)) continue;
        nativeProjectContacts.push({ projectId: target.projectId,sourceId: row.source_id,sourceVersionId: row.source_version_id,
          sourceUrl: row.source_url,rawHash: row.raw_hash,locator: value.locator,hash: value.hash,cityNames });
      }
      // A source-reported destination is a traversal clue, never ownership or a social account.
      const website = row.native_website;
      if (/^homeportal-json-7(?=:|$)/u.test(row.extraction_version) && website && typeof website === 'object' && !Array.isArray(website)) {
        const candidate = website as Record<string, unknown>;
        const provenance = candidate.provenance as Partial<Provenance> | undefined;
        if (typeof candidate.url === 'string' && provenance?.sourceUrl === row.source_url &&
          provenance.locator === 'json:$.data.basicData.website_of_residential_complex' && typeof provenance.quote === 'string' &&
          validatePublicUrl(provenance.quote.trim()).toString() === validatePublicUrl(candidate.url).toString()) {
          websiteCandidates.push({ url: validatePublicUrl(candidate.url).toString(), provenance: provenance as Provenance,
            sourceId: row.source_id, sourceVersionId: row.source_version_id, rawHash: row.raw_hash });
        }
      }
    } catch { /* An invalid or non-native capture is not independent contact evidence. */ }
  }
  const domains = new Set<string>();
  const profiles = new Map<string, SocialProfile>();
  const socialProfileSources: NonNullable<TargetWebPresence['socialProfileSources']> = [];
  const websites = new Set<string>();
  const documentIdentifiers = new Set<string>();
  for (const row of rows.rows) {
    // Identifiers from linked source content are search clues, not document verification.
    for (const match of row.text_content.matchAll(/\bKZ[A-Z0-9]{10,30}\b/gu)) {
      if (documentIdentifiers.size >= 32) break;
      documentIdentifiers.add(match[0]);
    }
    try {
      const website = validatePublicUrl(row.url);
      const host = website.hostname.toLowerCase().replace(/\.$/, '');
      const configured = Array.isArray(row.domains) && row.domains.slice(0, 64).some(value => {
        if (typeof value !== 'string') return false;
        try {
          const candidate = validatePublicUrl(`https://${value}`);
          return candidate.pathname === '/' && !candidate.search && !candidate.hash && candidate.hostname.toLowerCase().replace(/\.$/, '') === host;
        } catch { return false; }
      });
      let discovered = false;
      if (row.proof && typeof row.proof === 'object' && !Array.isArray(row.proof)) {
        const proof = row.proof as Record<string, unknown>;
        const own = proof.selfIdentification as Record<string, unknown> | undefined;
        const identity = own?.identity as { status?: unknown; subject?: { type?: unknown; id?: unknown } } | undefined;
        const origin = proof.provenance as { sourceUrl?: unknown; locator?: unknown; quote?: unknown } | undefined;
        const native = proof.nativeContactSupport as { sourceId?: unknown; sourceVersionId?: unknown; scope?: unknown } | undefined;
        const contact = own?.contact as { hash?: unknown; locator?: unknown } | undefined;
        const nativeSupport = native?.scope === 'whole_complex' && own?.sourceId === row.source_id && own.sourceVersionId === row.source_version_id
          && typeof contact?.locator === 'string' && /^html:a:\d+$/u.test(contact.locator)
          && nativeProjectContacts.some(current => current.sourceId === native.sourceId && current.sourceVersionId === native.sourceVersionId
            && current.rawHash === proof.originRawHash && current.sourceUrl === origin?.sourceUrl && current.locator === origin?.locator
            && current.hash === contact.hash);
        const linkedSupport = !native && typeof origin?.sourceUrl === 'string' && !!validatePublicUrl(origin.sourceUrl)
          && typeof origin.locator === 'string' && !!origin.locator && typeof origin.quote === 'string' && !!origin.quote.trim();
        // Either the existing incoming link or a current independent native contact supports this exact capture.
        discovered = proof.role === 'project' && !!target.projectId && own?.sourceUrl === row.url
          && own.rawHash === row.raw_hash && /^[a-f0-9]{64}$/.test(String(proof.originRawHash))
          && identity?.status === 'matched' && identity.subject?.type === 'project' && identity.subject.id === target.projectId
          && (linkedSupport || !!nativeSupport)
          && Array.isArray(own.provenance) && own.provenance.some(entry => !!entry && typeof entry === 'object'
            && entry.sourceUrl === row.url && typeof entry.quote === 'string' && !!entry.quote.trim());
      }
      if (!configured && !discovered) continue;
      domains.add(host);
      websites.add(website.toString());
      const links = Array.isArray(row.links) ? row.links.slice(0, 1_000).filter((link): link is { url: string; text: string; locator: string } =>
        !!link && typeof link === 'object' && typeof link.url === 'string' && typeof link.text === 'string' && typeof link.locator === 'string') : [];
      for (const profile of extractSocialProfiles(links,row.url)) {
        if (profiles.size < 32 && !profiles.has(profile.url)) profiles.set(profile.url,profile);
        if (socialProfileSources.length < 32 && row.page_review && /^[a-f0-9]{64}$/u.test(row.raw_hash)) socialProfileSources.push({
          profile,subject:{type:row.subject_type,id:row.subject_id},sourceVersionId:row.source_version_id,rawHash:row.raw_hash,pageReview:row.page_review,
        });
      }
    } catch { /* Invalid or retired website metadata grants no domain or account trust. */ }
  }
  const projectLocationWitnesses = await loadProjectLocationWitnesses(target);
  return { domains: [...domains].sort(), socialProfiles: [...profiles.values()], websiteUrls: [...websites].sort(), documentIdentifiers: [...documentIdentifiers].sort(),
    ...(projectLocationWitnesses.length ? { projectLocationWitnesses } : {}),
    ...(socialProfileSources.length ? {socialProfileSources} : {}),
    ...(nativeProjectContacts.length ? { nativeProjectContacts } : {}), ...(websiteCandidates.length ? { websiteCandidates } : {}) };
}
