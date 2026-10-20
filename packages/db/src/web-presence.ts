import { createHash } from 'node:crypto';
import { getActiveDatasetSql } from '../../config/src/index.js';
import { getPool } from './client.js';
import { storage } from './storage.js';
import { legalNameKey } from '../../connectors/src/legal-identity.js';
import { validatePublicUrl } from '../../connectors/src/http.js';
import { decodeText, extractHtml } from '../../connectors/src/extraction.js';
import { extractSocialProfiles, type SocialProfile } from '../../connectors/src/social-profiles.js';
import type { Provenance, SourceTarget } from '../../connectors/src/types.js';
import type { NativeProjectContact } from '../../connectors/src/project-contact.js';
import { loadProjectLocationWitnesses } from './project-location-witness.js';
import type { ProjectLocationWitness } from '../../connectors/src/project-location.js';

export interface PublisherProfileCandidate {
  profile: SocialProfile;
  projectId: string;
  landing: { materialId: string; materialVersionId: string; sourceVersionId: string; rawHash: string; sourceUrl: string;
    confirmedProjectLink: { linkId: string; subjectType: 'project'; subjectId: string; confirmed: true; basis: string; partIds: string[] }; pageReview: unknown;
    provenance: Provenance; destinationUrl: string };
  homepage: { materialId: string; materialVersionId: string; sourceVersionId: string; rawHash: string; sourceUrl: string;
    pageReview: unknown; profileProvenance: Provenance };
}

export interface TargetWebPresence {
  domains: string[]; socialProfiles: SocialProfile[]; websiteUrls: string[]; documentIdentifiers: string[]; nativeProjectContacts?: NativeProjectContact[];
  websiteCandidates?: { url: string; provenance: Provenance; sourceId: string; sourceVersionId: string; rawHash: string }[];
  verifiedProjectWebsiteCaptures?: { url: string; sourceId: string; sourceVersionId: string; materialVersionId: string; rawHash: string }[];
  publisherProfileCandidates?: PublisherProfileCandidate[];
  projectLocationWitnesses?: ProjectLocationWitness[];
  /** Current first-party website references; the immutable capture must still prove the exact outbound profile link. */
  socialProfileSources?: { profile: SocialProfile; subject: { type: 'project' | 'company'; id: string };
    sourceVersionId: string; rawHash: string; pageReview: unknown }[];
}

/** SQL guard for a current saved project-site capture; aliases are the owning image query's current rows. */
export function currentOwnProjectWebsiteCaptureSql(projectAlias: 'p' | 'project' = 'p'): string {
  return `source.adapter_id IN ('public-web-search','project-documents')
    AND link.subject_type='project' AND link.subject_id=${projectAlias}.id AND link.confirmed AND cardinality(link.part_ids)=0
    AND origin.source_version_id=capture.id AND origin.source_id=capture.source_id AND origin.source_url=material.url
    AND version.payload#>>'{metadata,websitePresence,role}'='project'
    AND version.payload#>>'{metadata,websitePresence,selfIdentification,sourceUrl}'=material.url
    AND version.payload#>>'{metadata,websitePresence,selfIdentification,rawHash}'=version.payload->>'rawHash'
    AND capture.raw_hash=version.payload->>'rawHash'
    AND version.payload#>>'{metadata,websitePresence,selfIdentification,identity,status}'='matched'
    AND version.payload#>>'{metadata,websitePresence,selfIdentification,identity,subject,type}'='project'
    AND version.payload#>>'{metadata,websitePresence,selfIdentification,identity,subject,id}'=${projectAlias}.id
    AND version.payload#>>'{metadata,websitePresence,originRawHash}' ~ '^[a-f0-9]{64}$'
    AND version.payload#>>'{metadata,websitePresence,provenance,sourceUrl}' ~ '^https?://[^[:space:]]+$'
    AND EXISTS(SELECT 1 FROM jsonb_array_elements(
      CASE WHEN jsonb_typeof(version.payload#>'{metadata,websitePresence,selfIdentification,provenance}')='array'
        THEN version.payload#>'{metadata,websitePresence,selfIdentification,provenance}' ELSE '[]'::jsonb END) proof
      WHERE proof->>'sourceUrl'=material.url AND length(btrim(proof->>'quote'))>0)
    AND length(btrim(version.payload#>>'{metadata,websitePresence,provenance,quote}'))>0`;
}

/** Reuse current, confirmed website sources for this subject; an article about it is not website ownership. */
export async function loadTargetWebPresence(target: SourceTarget): Promise<TargetWebPresence> {
  const names = new Set((target.developerNames ?? []).map(legalNameKey).filter(Boolean));
  const companyIds = [...new Set([...(target.companyId ? [target.companyId] : []),
    ...(target.projectId ? (target.companies ?? []).filter(company => company.names.some(name => names.has(legalNameKey(name)))).map(company => company.id) : [])])];
  if (!target.projectId && !companyIds.length) return { domains: [], socialProfiles: [], websiteUrls: [], documentIdentifiers: [] };
  const rows = await getPool().query<{ id: string; url: string; domains: unknown; links: unknown; proof: unknown; raw_hash: string;
    text_content: string; source_id: string; source_version_id: string; source_url: string; source_storage_key: string | null;
    source_raw_hash: string; source_status: string; content_type: string; material_version_id: string;
    extraction_version: string; manual: boolean | null; subject_type: 'project' | 'company'; subject_id: string; part_ids: string[];
    link_id: string; link_basis: string; page_review: unknown; native_project_eligible: boolean | null; native_contacts: unknown;
    native_website: unknown; source_city: unknown }>(`
    SELECT DISTINCT m.id,m.url,m.source_id,m.current_version_id AS material_version_id,
      sv.id AS source_version_id,sv.payload#>>'{metadata,provenance,0,sourceUrl}' AS source_url,
      sv.payload->>'storageKey' AS source_storage_key,sv.raw_hash AS source_raw_hash,sv.status AS source_status,sv.content_type,
      s.payload->'config'->'confirmedDomains' AS domains,v.payload->'metadata'->'links' AS links,
      v.payload->'metadata'->'websitePresence' AS proof,v.payload->>'rawHash' AS raw_hash,v.text_content,
      l.subject_type,l.subject_id,l.part_ids,l.id AS link_id,l.basis AS link_basis,v.payload#>'{metadata,pageReview}' AS page_review,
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
  const publisherProfileCandidates: PublisherProfileCandidate[] = [];
  if (target.projectId) {
    const roots = new Map<string, { landing: typeof rows.rows[number]; provenance: Provenance }>();
    for (const landing of rows.rows) {
      const landingReview = landing.page_review && typeof landing.page_review === 'object' && !Array.isArray(landing.page_review)
        ? landing.page_review as Record<string, unknown> : undefined;
      if (roots.size >= 5 || landing.subject_type !== 'project' || landing.subject_id !== target.projectId || landing.part_ids.length !== 0
        || landing.source_id !== 'public-web-search' || landing.source_status !== 'available' || landing.manual === true
        || !landing.content_type.toLowerCase().startsWith('text/html') || !/^[a-f0-9]{64}$/u.test(landing.raw_hash)
        || landing.raw_hash !== landing.source_raw_hash || !landing.source_storage_key || landing.source_url !== landing.url
        || !landingReview || landingReview.rawHash !== landing.raw_hash || landingReview.status === 'unavailable'
        || landingReview.retryable !== false || typeof landingReview.modelObserved !== 'string' || !landingReview.modelObserved
        || typeof landingReview.captureHash !== 'string' || !/^[a-f0-9]{64}$/u.test(landingReview.captureHash)
        || typeof landingReview.sha256 !== 'string' || !/^[a-f0-9]{64}$/u.test(landingReview.sha256)
        || landingReview.storageKey !== `private/${landingReview.sha256.slice(0, 2)}/${landingReview.sha256}`) continue;
      try {
        const captured = await storage.get(landing.source_storage_key);
        if (createHash('sha256').update(captured).digest('hex') !== landing.raw_hash) continue;
        const landingUrl = validatePublicUrl(landing.url);
        if (landingUrl.protocol !== 'https:') continue;
        for (const link of extractHtml(decodeText(captured), landing.url).links) {
          if (!/^html:a:\d+$/u.test(link.locator)) continue;
          const destination = validatePublicUrl(link.url);
          if (destination.protocol !== 'https:' || destination.origin !== landingUrl.origin
            || destination.pathname !== '/' || destination.search || destination.hash) continue;
          const url = destination.toString();
          if (!roots.has(url)) roots.set(url, { landing, provenance: { sourceUrl: landing.url, locator: link.locator, quote: url } });
          if (roots.size >= 5) break;
        }
      } catch { /* An unreadable or changed retained landing capture cannot seed a candidate. */ }
    }
    if (roots.size) {
      const homepages = await getPool().query<{ id: string; url: string; source_version_id: string; source_storage_key: string | null;
        source_raw_hash: string; source_status: string; content_type: string; raw_hash: string; material_version_id: string;
        page_review: unknown; source_url: string; manual: boolean | null }>(`
        SELECT m.id,m.url,m.current_version_id AS material_version_id,sv.id AS source_version_id,
          sv.payload->>'storageKey' AS source_storage_key,sv.raw_hash AS source_raw_hash,sv.status AS source_status,sv.content_type,
          v.payload->>'rawHash' AS raw_hash,v.payload#>'{metadata,pageReview}' AS page_review,
          sv.payload#>>'{metadata,provenance,0,sourceUrl}' AS source_url,
          sv.payload#>>'{metadata,manual}'='true' AS manual
        FROM materials m JOIN material_versions v ON v.id=m.current_version_id
        JOIN source_versions sv ON sv.id=v.source_version_id AND sv.source_id=m.source_id
        JOIN sources s ON s.id=m.source_id
        WHERE m.dataset=${getActiveDatasetSql()} AND m.source_id='public-web-search' AND s.enabled
          AND m.url=ANY($1::text[]) AND sv.status='available' AND v.extraction_status IN ('ready','partial')
        ORDER BY m.url LIMIT 5`, [[...roots.keys()]]);
      for (const homepage of homepages.rows) {
        const path = roots.get(homepage.url);
        const pointer = homepage.page_review;
        if (!path || homepage.source_status !== 'available' || homepage.manual === true || homepage.source_url !== homepage.url
          || !homepage.content_type.toLowerCase().startsWith('text/html') || !/^[a-f0-9]{64}$/u.test(homepage.raw_hash)
          || homepage.raw_hash !== homepage.source_raw_hash || !homepage.source_storage_key || !pointer
          || typeof pointer !== 'object' || Array.isArray(pointer)) continue;
        const review = pointer as Record<string, unknown>;
        if (review.rawHash !== homepage.raw_hash || review.status === 'unavailable' || review.retryable !== false
          || typeof review.modelObserved !== 'string' || !review.modelObserved
          || typeof review.captureHash !== 'string' || !/^[a-f0-9]{64}$/u.test(review.captureHash)
          || typeof review.sha256 !== 'string' || !/^[a-f0-9]{64}$/u.test(review.sha256)
          || review.storageKey !== `private/${review.sha256.slice(0, 2)}/${review.sha256}`) continue;
        try {
          const captured = await storage.get(homepage.source_storage_key);
          if (createHash('sha256').update(captured).digest('hex') !== homepage.raw_hash) continue;
          const profiles = extractSocialProfiles(extractHtml(decodeText(captured), homepage.url).links, homepage.url)
            .filter(profile => profile.platform === 'instagram');
          for (const profile of profiles) {
            if (publisherProfileCandidates.length >= 32) break;
            publisherProfileCandidates.push({ profile, projectId: target.projectId,
              landing: { materialId: path.landing.id, materialVersionId: path.landing.material_version_id,
                sourceVersionId: path.landing.source_version_id, rawHash: path.landing.raw_hash, sourceUrl: path.landing.url,
                confirmedProjectLink: { linkId: path.landing.link_id, subjectType: 'project', subjectId: target.projectId,
                  confirmed: true, basis: path.landing.link_basis, partIds: path.landing.part_ids },
                pageReview: path.landing.page_review, provenance: path.provenance, destinationUrl: homepage.url },
              homepage: { materialId: homepage.id, materialVersionId: homepage.material_version_id,
                sourceVersionId: homepage.source_version_id, rawHash: homepage.raw_hash, sourceUrl: homepage.url,
                pageReview: pointer, profileProvenance: profile.provenance } });
          }
        } catch { /* An unreadable or changed retained homepage capture cannot supply a profile candidate. */ }
      }
    }
  }
  const nativeProjectContacts: NativeProjectContact[] = [];
  const websiteCandidates: NonNullable<TargetWebPresence['websiteCandidates']> = [];
  const verifiedProjectWebsiteCaptures: NonNullable<TargetWebPresence['verifiedProjectWebsiteCaptures']> = [];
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
          && row.source_url === row.url && row.source_raw_hash === row.raw_hash
          && own.rawHash === row.raw_hash && /^[a-f0-9]{64}$/.test(String(proof.originRawHash))
          && identity?.status === 'matched' && identity.subject?.type === 'project' && identity.subject.id === target.projectId
          && (linkedSupport || !!nativeSupport)
          && Array.isArray(own.provenance) && own.provenance.some(entry => !!entry && typeof entry === 'object'
            && entry.sourceUrl === row.url && typeof entry.quote === 'string' && !!entry.quote.trim());
      }
      if (discovered && row.subject_type === 'project' && row.subject_id === target.projectId && row.part_ids.length === 0) {
        verifiedProjectWebsiteCaptures.push({ url: row.url,sourceId: row.source_id,sourceVersionId: row.source_version_id,
          materialVersionId: row.material_version_id,rawHash: row.raw_hash });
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
    ...(publisherProfileCandidates.length ? { publisherProfileCandidates } : {}),
    ...(nativeProjectContacts.length ? { nativeProjectContacts } : {}), ...(websiteCandidates.length ? { websiteCandidates } : {}),
    ...(verifiedProjectWebsiteCaptures.length ? { verifiedProjectWebsiteCaptures } : {}) };
}
