import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import { getConfig } from '../../../packages/config/src/index.js';
import { canonicalJson } from '../../../packages/connectors/src/hash.js';
import type { AnalysisLimits } from '../../../packages/analysis-contracts/src/types.js';
import { matchSourceTarget } from '../../../packages/connectors/src/entity-match.js';
import type { NormalizedSourceRecord, SourceIdentityMatch, SourceTarget } from '../../../packages/connectors/src/types.js';
import { matchProjectLocation, nativeCatalogueProjectAffiliation } from '../../../packages/connectors/src/project-location.js';
import { guardResearchPhase } from '../../../packages/db/src/source-links.js';
import { getAnalysisConfiguration } from './config.js';
import { IDENTITY_POLICY_VERSION, identityVerdictSchema } from './identity-contracts.js';
import type { IdentityInput } from './identity-contracts.js';
import { type IdentityRun, runEveIdentityMatch } from './identity-eve.js';
import { redactSensitiveText } from '../../../packages/analysis-contracts/src/validation.js';

const inflight = new Map<string, Promise<IdentityRun>>();
const cachedDecision = z.object({ version: z.literal(IDENTITY_POLICY_VERSION), model: z.string(), verdict: identityVerdictSchema });

export function validateIdentityDecision(value: unknown, input: IdentityInput): SourceIdentityMatch {
  const verdict = identityVerdictSchema.parse(value);
  const subject = verdict.subject;
  const allowed = subject && (subject.type === 'project' ? subject.id === input.target.projectId
    : subject.id === input.target.companyId || input.target.companies?.some(company => company.id === subject.id));
  if (verdict.status === 'matched' ? !allowed || verdict.evidence.length === 0 : subject !== null) throw new Error('Вердикт ссылается на неподтверждённый объект');
  const evidence = verdict.evidence.map(item => {
    const passage = input.passages.find(candidate => candidate.id === item.passageId);
    if (!passage?.text.includes(item.quote)) throw new Error('Основание сопоставления отсутствует в тексте источника');
    return { sourceUrl: input.source.url, locator: `identity:${item.passageId}`, quote: item.quote };
  });
  if (verdict.status === 'matched' && subject?.type === 'project' && input.targetProjectType === 'residential') {
    const sourceText = input.passages.map(passage => passage.text).join('');
    const locationContext = input.source.kind === 'project' || input.source.kind === 'advertisement';
    const sourceMatch = matchSourceTarget(sourceText, input.target, input.source.url, 'publication');
    // A model may resolve incomplete cross-paragraph context. Only the location
    // guard's downgrade of an otherwise matched project is a boundary veto.
    const locationConflict = locationContext && sourceMatch.status === 'matched' && sourceMatch.subject?.type === 'project'
      && matchProjectLocation(sourceText, input.target, input.source.url).status !== 'matched';
    const projectTarget: SourceTarget = { projectId: input.target.projectId, projectName: input.target.projectName,
      projectAliases: input.target.projectAliases, city: input.target.city, address: input.target.address };
    const quotedText = evidence.map(item => item.quote).join('\n\n');
    const quotedMatch = matchSourceTarget(quotedText, input.target, input.source.url, 'publication');
    const projectEvidence = matchSourceTarget(quotedText, projectTarget, input.source.url, 'publication');
    const projectSource = matchSourceTarget(sourceText, projectTarget, input.source.url, 'publication');
    const scoped = { text: sourceText, title: '', url: input.source.url,
      identity: { status: verdict.status, subject, method: 'model' as const, evidence, reasons: verdict.reasons } };
    guardResearchPhase(scoped, projectTarget);
    if (sourceMatch.status === 'unrelated' || quotedMatch.status === 'unrelated' ||
      projectSource.status === 'unrelated' || !projectSource.evidence.length || projectEvidence.status === 'unrelated' || !projectEvidence.evidence.length
      || locationConflict || scoped.identity.status !== 'matched') {
      throw new Error('Вердикт о ЖК противоречит типу или идентификаторам объекта в тексте источника');
    }
  }
  return { status: verdict.status, subject, method: 'model', evidence, reasons: verdict.reasons };
}

/** Keep publisher text separate from title/index geography, and expose any configured truncation to the model. */
export function prepareIdentityInput(normalized: NormalizedSourceRecord, target: SourceTarget, limits: Pick<AnalysisLimits, 'maxMaterialCharacters' | 'maxInputTokens'>): IdentityInput {
  const bins = [...new Set([...(target.bins ?? []), ...(target.companies ?? []).flatMap(company => company.bins)])];
  const text = redactSensitiveText(normalized.text.slice(0, limits.maxMaterialCharacters), bins);
  const input: IdentityInput = { target, targetProjectType: target.projectId ? 'residential' : null,
    source: { url: normalized.url, title: redactSensitiveText(normalized.title, bins), kind: normalized.kind,
      author: typeof normalized.metadata.author === 'string' ? redactSensitiveText(normalized.metadata.author, bins) : null,
      textOrigin: typeof normalized.metadata.textOrigin === 'string' ? normalized.metadata.textOrigin : 'source_document', textComplete: false },
    passages: [] };
  let remainingBytes = Math.max(0, Math.floor(limits.maxInputTokens / 2) - Buffer.byteLength(JSON.stringify(input)));
  let included = 0;
  for (let offset = 0; offset < text.length; offset += 1600) {
    const passage = { id: `p${input.passages.length + 1}`, text: text.slice(offset, offset + 1600) };
    const bytes = Buffer.byteLength(JSON.stringify(passage));
    if (bytes > remainingBytes) break;
    input.passages.push(passage); remainingBytes -= bytes; included += passage.text.length;
  }
  input.source.textComplete = included === text.length && normalized.text.length <= limits.maxMaterialCharacters;
  return input;
}

/** Only native, creative-only ads may share a verdict; native IDs never become project/brand ownership proof. */
export function identityCacheKey(normalized: NormalizedSourceRecord, input: IdentityInput, model: string): string {
  const metadata = normalized.metadata;
  const filters = metadata.verifiedFilters;
  const account = metadata.advertiserId;
  let native = false;
  if (normalized.kind === 'advertisement' && normalized.parserVersion === 'advertising-8' && metadata.text === normalized.text
    && (metadata.creativeTextStatus === 'source_text' || metadata.creativeTextStatus === 'frame_dom_text' || metadata.creativeTextStatus === 'ocr_frame_text' || metadata.creativeTextStatus === 'preview_payload_text')
    && normalized.title === `${normalized.sourceId === 'meta-ads' ? 'Meta Ads Library' : 'Google Ads Transparency'} — объявление ${normalized.externalId}`
    && filters && typeof filters === 'object' && !Array.isArray(filters) && 'country' in filters && filters.country === 'KZ'
    && metadata.id === normalized.externalId && typeof account === 'string' && normalized.text.trim()) {
    try {
      const url = new URL(normalized.url);
      if (!url.username && !url.password && url.protocol === 'https:' && url.searchParams.get('country') === 'KZ'
        && normalized.sourceId === 'meta-ads' && metadata.transport === 'browser' && /^(?:www\.)?facebook\.com$/.test(url.hostname)
        && url.pathname === '/ads/library/' && url.searchParams.get('id') === normalized.externalId
        && /^\d{1,30}$/.test(account) && /^\d{1,30}$/.test(normalized.externalId)) native = true;
      if (!url.username && !url.password && normalized.sourceId === 'google-ads' && metadata.transport === 'google-native-http' && url.origin === 'https://adstransparency.google.com'
        && url.pathname === `/advertiser/${account}/creative/${normalized.externalId}` && url.searchParams.get('region') === 'KZ'
        && /^AR\d{1,30}$/.test(account) && /^CR\d{1,30}$/.test(normalized.externalId)) {
        const lookup = metadata.googleNative;
        if (lookup && typeof lookup === 'object' && !Array.isArray(lookup) && 'lookupResponseSha256' in lookup && lookup.lookupResponseSha256 === normalized.rawHash
          && 'countryEntry' in lookup && lookup.countryEntry && typeof lookup.countryEntry === 'object' && !Array.isArray(lookup.countryEntry)
          && '1' in lookup.countryEntry && lookup.countryEntry['1'] === 2398
          && 'countryProof' in filters && filters.countryProof === 'lookup:1.17[1=2398]') native = true;
      }
    } catch { /* An unproved card retains the original per-record cache, never a shared native verdict. */ }
  }
  const prepared = native ? { ...input, source: { ...input.source, title: '', url: '' } } : input;
  // Keep the whole prepared target/context and every passage; strip only per-card ID title/URL after native validation.
  return createHash('sha256').update(canonicalJson({ version: IDENTITY_POLICY_VERSION, model,
    ...(native ? { nativeAdvertising: { version: 'native-creative-1', sourceId: normalized.sourceId, account, country: 'KZ',
      advertiserName: typeof metadata.advertiserName === 'string' ? metadata.advertiserName : null } } : {}),
    sourceHash: native ? createHash('sha256').update(normalized.text).digest('hex') : normalized.normalizedHash, input: prepared })).digest('hex');
}

/** The model sees prepared text only; the cache includes both source content and current target identifiers. */
export async function resolveSourceIdentity(normalized: NormalizedSourceRecord, target: SourceTarget, signal?: AbortSignal,
  limits?: Pick<AnalysisLimits, 'maxMaterialCharacters' | 'maxInputTokens'>): Promise<SourceIdentityMatch> {
  const nativeCatalogue = nativeCatalogueProjectAffiliation({ target, sourceUrl: normalized.url,
    catalogue: normalized.metadata.nativeCatalogue });
  if (nativeCatalogue) return nativeCatalogue;
  const preliminary = normalized.identity ?? matchSourceTarget(normalized.text, target, normalized.url,
    normalized.kind === 'geometry' || normalized.metadata.identityFields || normalized.metadata.registryFields ? 'record' : 'publication');
  if (normalized.kind === 'news' && normalized.metadata.articleTextAvailable === false) {
    return preliminary.status === 'matched' ? { ...preliminary, status: 'ambiguous', subject: null,
      reasons: [...preliminary.reasons, 'News-index metadata is only a candidate; publisher article text is unavailable.'] } : preliminary;
  }
  if (preliminary.status !== 'ambiguous' || normalized.metadata.aiUsePermitted === false
    || (normalized.metadata.residentSubmission === true ? normalized.text.trim().length === 0 : normalized.text.trim().length < 80)) return preliminary;
  const config = await getAnalysisConfiguration();
  const input = prepareIdentityInput(normalized, target, limits ?? config.limits);
  if (!input.passages.length) return { ...preliminary, reasons: [...preliminary.reasons, 'Настроенного лимита недостаточно для сопоставления текста.'] };
  const key = identityCacheKey(normalized, input, config.model);
  const directory = join(getConfig().storageDir, 'identity-matches');
  const path = join(directory, `${key}.json`);
  try {
    const cached = cachedDecision.parse(JSON.parse(await readFile(path, 'utf8')));
    if (cached.model === config.model) return validateIdentityDecision(cached.verdict, input);
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error;
  }
  const existing = inflight.get(key);
  if (existing) return validateIdentityDecision((await existing).verdict, input);
  const pending = runEveIdentityMatch(input, signal);
  inflight.set(key, pending);
  try {
    const run = await pending;
    const match = validateIdentityDecision(run.verdict, input);
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const temporary = join(directory, `${key}.${randomUUID()}.tmp`);
    try {
      await writeFile(temporary, JSON.stringify({ version: IDENTITY_POLICY_VERSION, input, ...run, createdAt: new Date().toISOString() }), { mode: 0o600, flag: 'wx' });
      await rename(temporary, path);
    } finally {
      await unlink(temporary).catch(error => { if (error.code !== 'ENOENT') throw error; });
    }
    return match;
  } finally { inflight.delete(key); }
}
