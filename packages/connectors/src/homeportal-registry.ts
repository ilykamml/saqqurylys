import { cityAliases, matchSourceTarget, projectSearchName } from './entity-match.js';
import type { DiscoveryInput, FetchedDocument, SourceAccess } from './types.js';
import type { HomeportalRegistryCheck } from '../../analysis-contracts/src/types.js';

export const HOMEPORTAL_REGISTRY_URL = 'https://homeportal.kz/ru/projects';
export const HOMEPORTAL_LOOKUP_URL = 'https://api.homeportal.kz/api/v1/getobjects';
export type HomeportalLookup = Omit<HomeportalRegistryCheck, 'registry' | 'provenance'> & {
  access: SourceAccess;
  document?: FetchedDocument;
  input: DiscoveryInput;
};

function object(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}
function nameKey(value: string): string {
  return projectSearchName(value).normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
}

/** Only the native, explicit empty first-page response establishes checked-not-found. */
export function homeportalLookup(input: DiscoveryInput, access: SourceAccess, document?: FetchedDocument): HomeportalLookup | undefined {
  const target = input.target;
  if (!target?.projectId) return undefined;
  const ids = { ...input.region?.externalIds, ...input.externalIds };
  const cityId = ids.cityId ?? ids.city_id;
  const regionCityId = input.region?.externalIds?.cityId ?? input.region?.externalIds?.city_id;
  const query = input.query?.trim() || target.projectName || null;
  const lookupQuery = query ? projectSearchName(query) : null;
  const base: HomeportalLookup = {
    projectId: target.projectId, state: 'not_checked', checkedAt: null,
    sourceUrl: HOMEPORTAL_REGISTRY_URL, query: lookupQuery, cityId: cityId !== undefined && /^\d{1,8}$/u.test(String(cityId)) ? String(cityId) : null,
    reason: 'Применимая проверка Жилищного портала КЖК по имени и городу не выполнена.', access, input: structuredClone(input), ...(document ? { document } : {}),
  };
  if (!target.projectName || !target.city || cityId === undefined || !/^\d{1,8}$/u.test(String(cityId))
    || !input.region?.name || !cityAliases(target.city).some(alias => nameKey(alias) === nameKey(input.region!.name!))
    || regionCityId === undefined || String(regionCityId) !== String(cityId)
    || !lookupQuery || ![target.projectName, ...target.projectAliases ?? []].some(name => nameKey(name) === nameKey(lookupQuery))
    || ids.objectId !== undefined || input.url) return base;
  base.checkedAt = document?.fetchedAt ?? access.checkedAt;
  if (access.status !== 'available') {
    const blocked = ['forbidden', 'permission_required', 'needs_authentication', 'needs_user_action', 'rate_limited'].includes(access.status);
    const unperformed = ['needs_configuration', 'no_coverage', 'unsupported'].includes(access.status);
    return { ...base, state: unperformed ? 'not_checked' : blocked ? 'blocked' : 'failed', checkedAt: unperformed ? null : base.checkedAt, reason: access.message };
  }
  if (!document) return { ...base, state: 'incomplete', reason: 'Нет сохранённого ответа поиска Жилищного портала КЖК.' };
  try {
    const url = new URL(document.url);
    const requestedUrl = new URL(document.requestedUrl);
    const requestedPage = input.cursor?.split(':')[0] ?? '1';
    if (url.origin !== 'https://api.homeportal.kz' || url.pathname !== '/api/v1/getobjects' || document.status < 200 || document.status >= 300
      || requestedUrl.origin !== url.origin || requestedUrl.pathname !== url.pathname
      || requestedUrl.searchParams.get('page') !== requestedPage || url.searchParams.get('page') !== requestedPage) throw new Error('Ответ не является успешной нативной выдачей Homeportal.');
    const response = object(JSON.parse(new TextDecoder().decode(document.body)));
    if (!(response.success === true || response.success === undefined && response.suceess === 1)) throw new Error('Homeportal не подтвердил успешное выполнение поиска.');
    const objects = object(object(response.data).objects);
    const rows = objects.data;
    const total = objects.total;
    const page = objects.current_page;
    const lastPage = objects.last_page;
    if (!Array.isArray(rows) || rows.some(row => !row || typeof row !== 'object' || Array.isArray(row))
      || !Number.isSafeInteger(total) || (total as number) < rows.length || !Number.isSafeInteger(page) || (page as number) < 1
      || !Number.isSafeInteger(lastPage) || (lastPage as number) < (page as number)
      || rows.some(row => !/^\d{1,10}$/u.test(String(object(row).id)))) throw new Error('Неполная или изменённая структура выдачи Homeportal.');
    const names = [target.projectName, ...target.projectAliases ?? []].map(nameKey);
    const matched = rows.some(value => {
      const row = object(value);
      const rowCity = object(row.city).id ?? row.city_id;
      const exactName = [row.name, row.residential_complex].some(name => typeof name === 'string' && names.includes(nameKey(name)));
      const scope = rowCity === undefined
        ? matchSourceTarget(`${row.name ?? row.residential_complex ?? ''}\n${row.address ?? ''}`, { projectId: target.projectId, projectName: target.projectName, projectAliases: target.projectAliases, city: target.city }, document.url).status === 'matched'
        : String(rowCity) === String(cityId);
      return exactName && scope;
    });
    if (matched) return { ...base, state: 'found', reason: 'В проверенной выдаче Жилищного портала КЖК найдено совпадение имени в выбранном городе.' };
    if (total === 0 && rows.length === 0 && page === 1 && lastPage === 1 && (!input.cursor || input.cursor === '1:0')) {
      return { ...base, state: 'not_found', reason: 'В успешно проверенной выдаче Жилищного портала КЖК по указанным имени и городу объект не найден. Это не доказывает отсутствие законного основания привлечения средств.' };
    }
    return { ...base, state: 'incomplete', reason: 'Выдача непустая, неоднозначная или просмотрена не с начала; отсутствие объекта не установлено.' };
  } catch (error) {
    return { ...base, state: 'failed', reason: error instanceof Error ? error.message : 'Не удалось проверить структуру ответа Homeportal.' };
  }
}
