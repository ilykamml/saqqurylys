import { getPool } from './client.js';
import { legalNameKey } from '../../connectors/src/legal-identity.js';
import { validatePublicUrl } from '../../connectors/src/http.js';
import { extractSocialProfiles, type SocialProfile } from '../../connectors/src/social-profiles.js';
import type { SourceTarget } from '../../connectors/src/types.js';

export interface TargetWebPresence { domains: string[]; socialProfiles: SocialProfile[]; websiteUrls: string[]; documentIdentifiers: string[] }

/** Reuse current, confirmed website sources for this subject; an article about it is not website ownership. */
export async function loadTargetWebPresence(target: SourceTarget): Promise<TargetWebPresence> {
  const names = new Set((target.developerNames ?? []).map(legalNameKey).filter(Boolean));
  const companyIds = [...new Set([...(target.companyId ? [target.companyId] : []),
    ...(target.projectId ? (target.companies ?? []).filter(company => company.names.some(name => names.has(legalNameKey(name)))).map(company => company.id) : [])])];
  if (!target.projectId && !companyIds.length) return { domains: [], socialProfiles: [], websiteUrls: [], documentIdentifiers: [] };
  const rows = await getPool().query<{ url: string; domains: unknown; links: unknown; proof: unknown; raw_hash: string; text_content: string }>(`
    SELECT DISTINCT m.id,m.url,s.payload->'config'->'confirmedDomains' AS domains,
      v.payload->'metadata'->'links' AS links,
      v.payload->'metadata'->'websitePresence' AS proof,sv.raw_hash,v.text_content
    FROM material_links l JOIN materials m ON m.id=l.material_id
    JOIN material_versions v ON v.id=m.current_version_id
    JOIN source_versions sv ON sv.id=v.source_version_id
    JOIN sources s ON s.id=m.source_id
    WHERE m.dataset='production' AND l.confirmed AND sv.status='available'
      AND v.extraction_status IN ('ready','partial')
      AND ((l.subject_type='project' AND l.subject_id=$1) OR (l.subject_type='company' AND l.subject_id=ANY($2::text[])))
      AND (jsonb_typeof(s.payload->'config'->'confirmedDomains')='array'
        OR v.payload->'metadata'->'websitePresence' IS NOT NULL
        OR m.source_id IN ('homeportal-detail','public-web-search','project-documents'))
    ORDER BY m.id LIMIT 200`, [target.projectId ?? null, companyIds]);
  const domains = new Set<string>();
  const profiles = new Map<string, SocialProfile>();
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
        // Both an explicit source link and this exact current capture must support the target website.
        discovered = proof.role === 'project' && !!target.projectId && own?.sourceUrl === row.url
          && own.rawHash === row.raw_hash && /^[a-f0-9]{64}$/.test(String(proof.originRawHash))
          && identity?.status === 'matched' && identity.subject?.type === 'project' && identity.subject.id === target.projectId
          && typeof origin?.sourceUrl === 'string' && !!validatePublicUrl(origin.sourceUrl)
          && typeof origin.locator === 'string' && !!origin.locator && typeof origin.quote === 'string' && !!origin.quote.trim()
          && Array.isArray(own.provenance) && own.provenance.some(entry => !!entry && typeof entry === 'object'
            && entry.sourceUrl === row.url && typeof entry.quote === 'string' && !!entry.quote.trim());
      }
      if (!configured && !discovered) continue;
      domains.add(host);
      websites.add(website.toString());
      const links = Array.isArray(row.links) ? row.links.slice(0, 1_000).filter((link): link is { url: string; text: string; locator: string } =>
        !!link && typeof link === 'object' && typeof link.url === 'string' && typeof link.text === 'string' && typeof link.locator === 'string') : [];
      for (const profile of extractSocialProfiles(links, row.url)) if (profiles.size < 32 && !profiles.has(profile.url)) profiles.set(profile.url, profile);
    } catch { /* Invalid or retired website metadata grants no domain or account trust. */ }
  }
  return { domains: [...domains].sort(), socialProfiles: [...profiles.values()], websiteUrls: [...websites].sort(), documentIdentifiers: [...documentIdentifiers].sort() };
}
