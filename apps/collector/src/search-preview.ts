import { createHash } from 'node:crypto';
import { z } from 'zod';
import { getConfig } from '../../../packages/config/src/index.js';
import { listAdapters, validatePublicUrl } from '../../../packages/connectors/src/index.js';
import type { AccessStatus, BrowserCaptureInput, ConnectorContext, DiscoveryInput, NormalizedSourceRecord, SourceAccess, SourceAdapter, SourceTarget } from '../../../packages/connectors/src/types.js';
import { prepareSourcePublication } from '../../../packages/db/src/publication.js';
import { readState, type StoreState } from '../../../packages/db/src/state.js';
import type { Region, Source } from '../../../packages/domain/src/index.js';
import { createConnectorContext } from './context.js';
import { activeCities, discoveryDefaults, targetRecord } from './targets.js';

export const SEARCH_PREVIEW_LIMITS = { concurrency: 4, recordsPerSource: 2, requestsPerSource: 12, sourceTimeoutMs: 30_000, requestTimeoutMs: 15_000, maxBytes: 8 * 1024 * 1024 } as const;
const CORPORATE_BIN = /^\d{4}[4-6]\d{7}$/;
export const previewSearchSchema = z.object({
  query: z.string().trim().min(2).max(120).refine(value => CORPORATE_BIN.test(value)
    || /\p{L}/u.test(value) && /^[\p{L}\p{N} '"«»“”‘’()№&+,—–-]+$/u.test(value),
  'Укажите название ЖК или точный 12-значный БИН юридического лица, без URL'),
}).strict();

export interface PreviewSource { id: string; name: string; url: string | null; sharedOrigin: string | null; sharedNames: string[] }
export interface PreviewAccess { status: AccessStatus | 'disabled'; message: string; httpStatus?: number; actionUrl?: string }
export interface PreviewRecord {
  id: string; title: string; url: string | null; kind: string; fetchedAt: string;
  text: string | null; textKind: 'facts' | 'quotation' | 'excerpt' | null;
  association: 'confirmed_project' | 'confirmed_company' | 'candidate' | 'unrelated';
  duplicateOf?: { sourceId: string; recordId: string };
  authors?: string[];
  accessNotes: string[];
}
export type PreviewEvent =
  | { type: 'start'; query: string; city: string; sources: PreviewSource[] }
  | { type: 'source'; sourceId: string; phase: 'queued' | 'discovering' | 'fetching' | 'done'; count: number; access?: PreviewAccess }
  | { type: 'record'; sourceId: string; record: PreviewRecord }
  | { type: 'target'; status: 'confirmed' | 'candidate' | 'unresolved'; message: string; name?: string; address?: string; bins?: string[]; participants?: string[]; point?: [number, number] }
  | { type: 'complete'; records: number; finishedAt: string }
  | { type: 'error'; message: string };

interface SourceGroup { descriptor: PreviewSource; source?: Source; adapter?: SourceAdapter }
interface ResolvedTarget { target: SourceTarget; externalIds: Record<string, string | number> }
interface BoundedContext { context: ConnectorContext; secrets: string[]; timedOut(): boolean; close(): void }

function link(value: unknown, secrets: string[] = []): string | null {
  if (typeof value !== 'string' || value.length > 4_096 || secrets.some(secret => value.includes(secret))) return null;
  try {
    const url = validatePublicUrl(value);
    for (const key of [...url.searchParams.keys()]) if (/^(?:api[_-]?key|access[_-]?token|bearer[_-]?token|token|key|authorization|auth|cookie|session(?:id)?|signature|password|secret)$/i.test(key)) url.searchParams.delete(key);
    return url.href;
  } catch { return null; }
}

function publicMessage(value: string, secrets: string[] = []): string {
  let message = value;
  for (const secret of secrets) message = message.split(secret).join('[скрыто]');
  return message.replace(/https?:\/\/[^\s<>"']+/g, value => link(value, secrets) ?? '[закрытая ссылка]')
    .replace(/(?:authorization|set-cookie|cookie|x-api-key)\s*[:=][^\r\n]*/gi, '[закрытые данные]')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '').slice(0, 700);
}

function publicAccess(access: SourceAccess, secrets: string[]): PreviewAccess {
  const actionUrl = link(access.action, secrets);
  return { status: access.status, message: publicMessage(access.message, secrets),
    ...(access.httpStatus ? { httpStatus: access.httpStatus } : {}), ...(actionUrl ? { actionUrl } : {}) };
}

function sourceGroups(sources: Source[], adapters: SourceAdapter[]): SourceGroup[] {
  const registry = new Map(adapters.map(adapter => [adapter.id, adapter]));
  const grouped = new Map<string, Source[]>();
  for (const source of sources) {
    if (source.config.searchable === false) continue;
    const origin = typeof source.config.sharedOrigin === 'string' ? source.config.sharedOrigin.trim() : '';
    const key = origin || `source:${source.id}`;
    grouped.set(key, [...(grouped.get(key) ?? []), source]);
  }
  const groups: SourceGroup[] = [...grouped.values()].map(members => {
    const rank = (source: Source) => Number(source.enabled) * 4 + Number(source.config.automatedCollection === true) * 2 + Number(registry.has(source.adapterId));
    members.sort((a, b) => rank(b) - rank(a) || a.id.localeCompare(b.id));
    const source = members[0]!;
    return { source, adapter: registry.get(source.adapterId), descriptor: {
      id: source.id, name: source.name, url: link(source.baseUrl),
      sharedOrigin: typeof source.config.sharedOrigin === 'string' ? source.config.sharedOrigin.slice(0, 160) : null,
      sharedNames: members.slice(1).map(member => member.name),
    } };
  });
  // An executable adapter without a persisted descriptor is visible as unconfigured, never run with invented settings.
  for (const adapter of adapters) if (!sources.some(source => source.adapterId === adapter.id)) groups.push({
    adapter, source: undefined, descriptor: { id: adapter.id, name: adapter.name, url: null, sharedOrigin: null, sharedNames: [] },
  });
  return groups;
}

/** The worker's context remains authoritative for settings, credentials, transport policy and browser authorization. */
function boundedContext(source: Source, adapter: SourceAdapter, parentSignal?: AbortSignal): BoundedContext {
  const deadline = new AbortController();
  const signal = parentSignal ? AbortSignal.any([parentSignal, deadline.signal]) : deadline.signal;
  const base = createConnectorContext(source, signal);
  const timer = setTimeout(() => deadline.abort(new DOMException('Короткий поиск достиг лимита времени', 'TimeoutError')), SEARCH_PREVIEW_LIMITS.sourceTimeoutMs);
  timer.unref();
  const secrets = Object.values(base.credentials ?? {}).filter((value): value is string => typeof value === 'string' && value.length > 0);
  const requestLimit = Math.max(1, Math.min(SEARCH_PREVIEW_LIMITS.requestsPerSource, source.schedule.maxRequestsPerRun));
  let requests = 0;
  const context: ConnectorContext = { ...base, signal,
    // This preview never grants permission to perform AI work.
    permissions: { ...base.permissions, aiUse: false },
    http: { async request(url, options = {}) {
      signal.throwIfAborted();
      if (++requests > requestLimit) return { access: { status: 'no_coverage', message: 'Достигнут лимит запросов короткого поиска, полный обход не выполнялся', checkedAt: new Date().toISOString() } };
      if (!base.http) throw new Error('Общий HTTP-контекст не настроен');
      return base.http.request(url, { ...options, signal: options.signal ? AbortSignal.any([signal, options.signal]) : signal,
        limits: { ...options.limits,
          timeoutMs: Math.min(SEARCH_PREVIEW_LIMITS.requestTimeoutMs, adapter.capabilities.limits.timeoutMs, options.limits?.timeoutMs ?? Infinity),
          maxBytes: Math.min(SEARCH_PREVIEW_LIMITS.maxBytes, adapter.capabilities.limits.maxBytes, options.limits?.maxBytes ?? Infinity),
        } });
    } },
    ...(base.browser ? { browser: { securityPolicy: 'public-network-only' as const, capture: (input: BrowserCaptureInput) => {
      signal.throwIfAborted();
      if (++requests > requestLimit) throw new DOMException('Достигнут лимит обращений короткого поиска', 'QuotaExceededError');
      return base.browser!.capture({ ...input, maxBytes: Math.min(input.maxBytes, SEARCH_PREVIEW_LIMITS.maxBytes),
        timeoutMs: Math.min(input.timeoutMs, SEARCH_PREVIEW_LIMITS.sourceTimeoutMs), signal: input.signal ? AbortSignal.any([signal, input.signal]) : signal });
    } } } : {}),
  };
  return { context, secrets, timedOut: () => deadline.signal.aborted, close: () => clearTimeout(timer) };
}

function requirement(source: Source, target: SourceTarget): string | null {
  switch (source.config.targetRequirements) {
    case 'bin': return target.bins?.length ? null : 'Нужен БИН юридического лица, Homeportal не установил его для этого запроса';
    case 'project': return target.projectName ? null : 'Нужен ЖК, связанный с этим БИН, однозначная карточка пока не найдена';
    case 'url': return typeof source.config.url === 'string' ? null : 'Нужна настроенная ссылка на документ или карточку источника';
    default: return target.projectName || target.bins?.length ? null : 'Не установлена цель поиска';
  }
}

function discoveryInput(source: Source, city: Region, resolved: ResolvedTarget, query?: string): DiscoveryInput {
  const coverage = source.coverage.find(item => item.regionId === city.id);
  const input = discoveryDefaults(source, { target: resolved.target,
    region: { id: city.id, name: city.name, externalIds: { ...city.externalIds, ...coverage?.externalIds } },
    externalIds: { ...coverage?.externalIds, ...resolved.externalIds }, limit: SEARCH_PREVIEW_LIMITS.recordsPerSource });
  return query === undefined ? input : { ...input, query };
}

function association(normalized: NormalizedSourceRecord, target: SourceTarget): PreviewRecord['association'] {
  if (normalized.identity?.status === 'unrelated') return 'unrelated';
  const subject = normalized.identity?.status === 'matched' ? normalized.identity.subject : null;
  if (subject?.type === 'project' && subject.id === target.projectId) return 'confirmed_project';
  if (subject?.type === 'company' && (subject.id === target.companyId || target.companies?.some(company => company.id === subject.id))) return 'confirmed_company';
  return 'candidate';
}

function publicRecord(group: SourceGroup, normalized: NormalizedSourceRecord, target: SourceTarget, secrets: string[]): PreviewRecord {
  const publication = group.source ? prepareSourcePublication(group.source, normalized) : null;
  const text = publication && !secrets.some(secret => publication.text.includes(secret)) ? publication.text.slice(0, 1_600) : null;
  const projection = normalized.metadata.publicProjection;
  const quotation = projection !== null && typeof projection === 'object' && !Array.isArray(projection)
    && 'kind' in projection && projection.kind === 'quotation' && 'text' in projection && projection.text === publication?.text;
  const authors = quotation && 'authors' in projection && Array.isArray(projection.authors)
    ? projection.authors.filter((value): value is string => typeof value === 'string').slice(0, 5).map(value => publicMessage(value, secrets).slice(0, 200)) : [];
  const accessNotes: string[] = [];
  for (const [key, label] of Object.entries({ publisherAccess: 'Доступ к оригиналу публикации', attachmentsAccess: 'Приложения карточки', permitDocumentAccess: 'Отдельный разрешительный документ' })) {
    const access = normalized.metadata[key];
    if (access && typeof access === 'object' && 'status' in access && access.status !== 'available' && 'message' in access && typeof access.message === 'string') {
      accessNotes.push(`${label}: ${publicMessage(access.message, secrets)}`);
    }
  }
  return { id: createHash('sha256').update(`${group.descriptor.id}\n${normalized.externalId}\n${normalized.url}`).digest('hex').slice(0, 24),
    title: publicMessage(normalized.title, secrets).slice(0, 240), url: link(normalized.url, secrets), kind: normalized.kind,
    fetchedAt: normalized.fetchedAt, text, textKind: !text ? null : quotation ? 'quotation' : normalized.metadata.publicFactsPermitted === true ? 'facts' : 'excerpt',
    association: association(normalized, target), ...(authors.length ? { authors } : {}), accessNotes };
}

function projectKey(value: string): string {
  return value.normalize('NFKC').toLocaleLowerCase('ru').replace(/^(?:жк|мжк|жилой комплекс)\s+/u, '').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
}

function legalNameKey(value: string): string {
  return value.normalize('NFKC').toLocaleLowerCase('ru')
    .replace(/товарищество с ограниченной ответственностью|акционерное общество|жауапкершілігі шектеулі серіктестігі/gu, ' ')
    .replace(/[^\p{L}\p{N}]+/gu, ' ').replace(/^(?:тоо|ао|жшс)\s+|\s+(?:тоо|ао|жшс)$/gu, '').replace(/\s+/gu, ' ').trim();
}

function resolvedProject(normalized: NormalizedSourceRecord, initial: SourceTarget, city: Region): ResolvedTarget {
  const participants = normalized.participants.filter(participant => participant.bin && CORPORATE_BIN.test(participant.bin));
  const companies = [...new Map(participants.map(participant => [participant.bin!, {
    id: `preview:bin:${participant.bin}`, names: participant.name ? [participant.name] : [], bins: [participant.bin!],
  }])).values()].slice(0, 8);
  const originalBin = initial.companyId && initial.bins?.[0];
  // Native city and object IDs are source-specific and must not override another connector's coverage mapping.
  const externalIds: Record<string, string | number> = {};
  const cadastral = normalized.provenance.find(item => item.locator.endsWith('.cadastral_number'))?.quote;
  if (cadastral && /^[\d:./ -]{3,80}$/.test(cadastral)) externalIds.cadastralNumber = cadastral;
  const geometry = normalized.geometries.find(item => item.validation === 'valid' && item.kind === 'project_point');
  if (geometry) externalIds.geometry = JSON.stringify(geometry.geometry);
  return { target: { projectId: `preview:homeportal:${normalized.externalId}`, projectName: normalized.project!.name, city: city.name,
    ...(normalized.project!.address ? { address: normalized.project!.address } : {}), companies,
    bins: [...new Set([...(initial.bins ?? []), ...companies.flatMap(company => company.bins)])],
    developerNames: [...new Set(participants.filter(participant => ['developer', 'authorized_company', 'brand_owner'].includes(participant.role)).flatMap(participant => participant.name ? [participant.name] : []))],
    ...(originalBin ? { companyId: `preview:bin:${originalBin}` } : {}),
  }, externalIds };
}

/**
 * Read-only live search for /demo and its NDJSON route, never ingest, queues, storage writes, LLM calls or fixtures.
 * Requires DEMO_MODE=false and persisted source descriptors; the first configured active city bounds the lookup.
 * Source config.searchable=false hides internal/manual helpers. Disabled external sources remain visible.
 * config.targetRequirements declares bin/project/either/url inputs; sharedOrigin merges correlated source datasets.
 * Settings, credential environment names and transport permissions are resolved only by createConnectorContext.
 * Preview-only subject IDs identify source-backed entities in memory and are never persisted as database subjects.
 */
export async function searchPreview(query: string, emit: (event: PreviewEvent) => void, signal?: AbortSignal): Promise<void> {
  const parsed = previewSearchSchema.parse({ query });
  signal?.throwIfAborted();
  if (getConfig().demoMode) { emit({ type: 'error', message: 'Живой поиск требует DEMO_MODE=false, учебные записи не используются' }); return; }
  let state: StoreState;
  try { state = await readState({}); }
  catch { emit({ type: 'error', message: 'Не удалось прочитать конфигурацию источников, проверьте DATABASE_URL и выполните db:seed' }); return; }
  signal?.throwIfAborted();
  const city = activeCities(state.regions)[0];
  if (!city) { emit({ type: 'error', message: 'Нет активного города поиска, включите город в конфигурации регионов' }); return; }
  const groups = sourceGroups(state.sources, listAdapters());
  const bin = CORPORATE_BIN.test(parsed.query) ? parsed.query : null;
  let resolved: ResolvedTarget = { target: bin ? { companyId: `preview:bin:${bin}`, bins: [bin], companies: [{ id: `preview:bin:${bin}`, names: [], bins: [bin] }], city: city.name }
    : { projectName: parsed.query, city: city.name }, externalIds: {} };
  let records = 0;
  const accessBySource = new Map<string, PreviewAccess>();
  const seen = new Map<string, { sourceId: string; recordId: string }>();
  emit({ type: 'start', query: parsed.query, city: city.name, sources: groups.map(group => group.descriptor) });
  for (const group of groups) emit({ type: 'source', sourceId: group.descriptor.id, phase: 'queued', count: 0 });

  async function run(group: SourceGroup, input: DiscoveryInput, onRecord?: (normalized: NormalizedSourceRecord, display: PreviewRecord) => void, recordLimit: number = SEARCH_PREVIEW_LIMITS.recordsPerSource): Promise<NormalizedSourceRecord[]> {
    signal?.throwIfAborted();
    const sourceId = group.descriptor.id;
    const finish = (access: PreviewAccess, count = 0) => { accessBySource.set(sourceId, access); emit({ type: 'source', sourceId, phase: 'done', count, access }); };
    const source = group.source;
    const adapter = group.adapter;
    if (!source) { finish({ status: 'needs_configuration', message: 'Адаптер зарегистрирован, но конфигурация источника не сохранена, выполните db:seed' }); return []; }
    if (!adapter) { finish({ status: 'unsupported', message: 'Для источника не зарегистрирован исполняемый адаптер' }); return []; }
    if (!source.enabled) { finish({ status: 'disabled', message: 'Источник выключен в конфигурации, сетевой запрос не выполнялся' }); return []; }
    if (!adapter.capabilities.discovery) { finish({ status: 'unsupported', message: 'Этот адаптер не поддерживает поиск по названию или БИН' }); return []; }
    if (source.config.automatedCollection !== true) { finish({ status: 'permission_required', message: 'Автоматический доступ не разрешен в настройках этого источника' }); return []; }
    const missing = requirement(source, input.target!);
    if (missing) { finish({ status: 'needs_configuration', message: missing }); return []; }
    let bounded: BoundedContext;
    try { bounded = boundedContext(source, adapter, signal); }
    catch { finish({ status: 'needs_configuration', message: 'Не удалось создать разрешенный сетевой контекст, проверьте настройки источника' }); return []; }
    const output: NormalizedSourceRecord[] = [];
    let access: PreviewAccess | undefined;
    try {
      emit({ type: 'source', sourceId, phase: 'discovering', count: 0 });
      const discovered = await adapter.discover(input, bounded.context);
      bounded.context.signal!.throwIfAborted();
      access = publicAccess(discovered.access, bounded.secrets);
      emit({ type: 'source', sourceId, phase: 'fetching', count: 0, access });
      for (const record of discovered.records.slice(0, recordLimit)) {
        bounded.context.signal!.throwIfAborted();
        const fetched = await adapter.fetch(targetRecord(record, input.target), bounded.context);
        bounded.context.signal!.throwIfAborted();
        if (fetched.access.status !== 'available' || !fetched.document) {
          access = fetched.access.status === 'available' ? { status: 'error', message: 'Источник не вернул содержимое найденной записи, это не пустая выдача' } : publicAccess(fetched.access, bounded.secrets);
          emit({ type: 'source', sourceId, phase: 'fetching', count: output.length, access });
          continue;
        }
        const normalized = await adapter.normalize(fetched, bounded.context);
        bounded.context.signal!.throwIfAborted();
        output.push(normalized);
        const display = publicRecord(group, normalized, input.target!, bounded.secrets);
        const fingerprint = `${link(normalized.url, bounded.secrets)}\n${normalized.significantHash}`;
        const duplicate = seen.get(fingerprint);
        if (duplicate && duplicate.sourceId !== sourceId) { display.duplicateOf = duplicate; display.text = null; display.textKind = null; }
        else seen.set(fingerprint, { sourceId, recordId: display.id });
        emit({ type: 'record', sourceId, record: display });
        onRecord?.(normalized, display);
        records++;
        emit({ type: 'source', sourceId, phase: 'fetching', count: output.length, access });
      }
      finish(access, output.length);
    } catch (failure) {
      if (signal?.aborted) throw signal.reason;
      const limited = failure instanceof DOMException && failure.name === 'QuotaExceededError';
      finish({ status: limited ? 'no_coverage' : bounded.timedOut() ? 'unavailable' : 'error', message: limited
        ? 'Достигнут лимит обращений короткого поиска, полный обход не выполнялся' : bounded.timedOut()
          ? 'Источник не завершил короткий поиск за 30 секунд, его запросы остановлены'
          : 'Не удалось получить или разобрать ответ источника, это не пустая выдача' }, output.length);
    } finally { bounded.close(); }
    return output;
  }

  const homeportal = groups.find(group => group.adapter?.id === 'homeportal-search');
  if (homeportal) {
    const initial = resolved.target;
    const previews = new Map<NormalizedSourceRecord, PreviewRecord>();
    const found = await run(homeportal, homeportal.source ? discoveryInput(homeportal.source, city, resolved, parsed.query) : { target: initial },
      (normalized, display) => { previews.set(normalized, display); });
    const candidates = found.filter(item => item.project && (!bin || item.participants.some(participant => participant.bin === bin)));
    const exact = bin ? candidates : candidates.filter(item => projectKey(item.project!.name) === projectKey(parsed.query));
    const selected = exact.length === 1 ? exact[0] : undefined;
    if (selected && homeportal.source) {
      resolved = resolvedProject(selected, initial, city);
      const display: PreviewRecord = { ...previews.get(selected)!, association: 'confirmed_project' };
      emit({ type: 'record', sourceId: homeportal.descriptor.id, record: display });
      const safeFacts = prepareSourcePublication(homeportal.source, selected) && selected.metadata.publicFactsPermitted === true;
      const geometry = selected.geometries.find(item => item.validation === 'valid' && item.kind === 'project_point')?.geometry;
      const coordinates = geometry?.type === 'Point' && Array.isArray(geometry.coordinates) ? geometry.coordinates : null;
      emit({ type: 'target', status: 'confirmed', message: 'Карточка ЖК установлена в Homeportal, связанные проверки используют ее адрес и БИН участников',
        ...(safeFacts ? { name: selected.project!.name, address: selected.project!.address ?? undefined, bins: resolved.target.bins,
          participants: selected.participants.flatMap(participant => participant.bin && CORPORATE_BIN.test(participant.bin) && participant.name ? [`${participant.name} — БИН ${participant.bin}`] : []),
          ...(coordinates && typeof coordinates[0] === 'number' && typeof coordinates[1] === 'number' ? { point: [coordinates[0], coordinates[1]] as [number, number] } : {}) } : {}) });
    } else emit({ type: 'target', status: candidates.length ? 'candidate' : 'unresolved', message: candidates.length
      ? 'Homeportal вернул кандидатов без единственного точного совпадения, их участники и адреса не объединены в одну цель'
      : bin ? 'Связанный ЖК в Homeportal не установлен, проверки компаний продолжаются по точному БИН'
        : 'Однозначная карточка Homeportal не установлена, поиск по названию продолжается только как поиск кандидатов' });
  } else emit({ type: 'target', status: 'unresolved', message: 'Homeportal не настроен, связь с ЖК не установлена' });

  let companyLookup: SourceGroup | undefined;
  if (!resolved.target.projectId && !resolved.target.bins?.length) {
    companyLookup = groups.find(group => group.adapter?.id === 'data-egov');
    if (companyLookup) {
      const previews = new Map<NormalizedSourceRecord, PreviewRecord>();
      const found = await run(companyLookup, companyLookup.source ? discoveryInput(companyLookup.source, city, resolved, parsed.query) : { query: parsed.query, target: resolved.target },
        (normalized, display) => { previews.set(normalized, display); }, 5);
      const exact = found.filter(item => {
        const reported = item.metadata.sourceReported as Record<string, unknown> | undefined;
        const names = [reported?.nameru, reported?.namekz, ...item.participants.map(participant => participant.name)];
        return item.participants.some(participant => participant.bin && CORPORATE_BIN.test(participant.bin))
          && names.some(name => typeof name === 'string' && legalNameKey(name) === legalNameKey(parsed.query));
      });
      if (exact.length === 1 && found.length < 5 && accessBySource.get(companyLookup.descriptor.id)?.status === 'available') {
        const selected = exact[0]!;
        const participant = selected.participants.find(item => item.bin && CORPORATE_BIN.test(item.bin))!;
        const id = `preview:bin:${participant.bin}`;
        resolved = { target: { companyId: id, city: city.name, bins: [participant.bin!], developerNames: [participant.name!],
          companies: [{ id, names: [participant.name!], bins: [participant.bin!] }] }, externalIds: {} };
        emit({ type: 'record', sourceId: companyLookup.descriptor.id, record: { ...previews.get(selected)!, association: 'confirmed_company' } });
        emit({ type: 'target', status: 'confirmed', message: 'Юридическое лицо найдено по полному названию, связанные проверки используют его БИН',
          name: participant.name!, bins: [participant.bin!], participants: [`${participant.name} — БИН ${participant.bin}`] });
      }
    }
  }
  const pending = groups.filter(group => group !== homeportal && group !== companyLookup);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(SEARCH_PREVIEW_LIMITS.concurrency, pending.length) }, async () => {
    while (next < pending.length) {
      signal?.throwIfAborted();
      const group = pending[next++]!;
      await run(group, group.source ? discoveryInput(group.source, city, resolved) : { target: resolved.target });
    }
  }));
  signal?.throwIfAborted();
  emit({ type: 'complete', records, finishedAt: new Date().toISOString() });
}
