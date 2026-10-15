import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import { getConfig } from '../../../packages/config/src/index.js';
import { canonicalJson } from '../../../packages/connectors/src/hash.js';
import { matchSourceTarget } from '../../../packages/connectors/src/entity-match.js';
import type { NormalizedSourceRecord, SourceIdentityMatch, SourceTarget } from '../../../packages/connectors/src/types.js';
import { getAnalysisConfiguration } from './config.js';
import { IDENTITY_POLICY_VERSION, identityVerdictSchema } from './identity-contracts.js';
import type { IdentityInput } from './identity-contracts.js';
import { runEveIdentityMatch } from './identity-eve.js';
import { redactSensitiveText } from './privacy.js';

const inflight = new Map<string, Promise<SourceIdentityMatch>>();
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
  return { status: verdict.status, subject, method: 'model', evidence, reasons: verdict.reasons };
}

/** The model sees prepared text only; the cache includes both source content and current target identifiers. */
export async function resolveSourceIdentity(normalized: NormalizedSourceRecord, target: SourceTarget, signal?: AbortSignal): Promise<SourceIdentityMatch> {
  const preliminary = normalized.identity ?? matchSourceTarget(normalized.text, target, normalized.url);
  if (normalized.kind === 'news' && normalized.metadata.articleTextAvailable === false) {
    return preliminary.status === 'matched' ? { ...preliminary, status: 'ambiguous', subject: null,
      reasons: [...preliminary.reasons, 'News-index metadata is only a candidate; publisher article text is unavailable.'] } : preliminary;
  }
  if (preliminary.status !== 'ambiguous' || normalized.text.trim().length < 80) return preliminary;
  const config = await getAnalysisConfiguration();
  const bins = [...new Set([...(target.bins ?? []), ...(target.companies ?? []).flatMap(company => company.bins)])];
  const text = redactSensitiveText(normalized.text.slice(0, config.limits.maxMaterialCharacters), bins);
  const passages: IdentityInput['passages'] = [];
  let remainingBytes = Math.max(0, Math.floor(config.limits.maxInputTokens / 2) - Buffer.byteLength(JSON.stringify(target)));
  for (let offset = 0; offset < text.length; offset += 1600) {
    const passage = { id: `p${passages.length + 1}`, text: text.slice(offset, offset + 1600) };
    const bytes = Buffer.byteLength(JSON.stringify(passage));
    if (bytes > remainingBytes) break;
    passages.push(passage); remainingBytes -= bytes;
  }
  if (!passages.length) return { ...preliminary, reasons: [...preliminary.reasons, 'Настроенного лимита недостаточно для сопоставления текста.'] };
  const input: IdentityInput = { target, source: { url: normalized.url, title: normalized.title, kind: normalized.kind,
    author: typeof normalized.metadata.author === 'string' ? redactSensitiveText(normalized.metadata.author, bins) : null }, passages };
  const key = createHash('sha256').update(canonicalJson({ version: IDENTITY_POLICY_VERSION, model: config.model, sourceHash: normalized.normalizedHash, input })).digest('hex');
  const directory = join(getConfig().storageDir, 'identity-matches');
  const path = join(directory, `${key}.json`);
  try {
    const cached = cachedDecision.parse(JSON.parse(await readFile(path, 'utf8')));
    if (cached.model === config.model) return validateIdentityDecision(cached.verdict, input);
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error;
  }
  const existing = inflight.get(key);
  if (existing) return existing;
  const pending = (async () => {
    const run = await runEveIdentityMatch(input, signal);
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
  })();
  inflight.set(key, pending);
  try { return await pending; } finally { inflight.delete(key); }
}
