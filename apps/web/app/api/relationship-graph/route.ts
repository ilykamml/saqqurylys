import type { CatalogFilters, RiskFactor } from '@saq/domain';
import { DataError } from '@saq/db';
import { readRelationshipGraph } from '../../../../../packages/db/src/relationship-graph';
import { authJson, readRequestSession } from '../../../lib/auth';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(request: Request): Promise<Response> {
  const actor = await readRequestSession(request);
  if (!actor) return authJson({ error: 'Требуется учётная запись сотрудника' }, 401);
  const query = new URL(request.url).searchParams;
  const factor = query.get('factor');
  const filters: CatalogFilters = {
    q: query.get('q')?.slice(0, 200), regionId: query.get('regionId') ?? undefined, cityId: query.get('cityId') ?? undefined,
    stage: query.get('stage') ?? undefined, zone: query.get('zone') ?? undefined, basis: query.get('basis') ?? undefined,
    dataAvailability: query.get('dataAvailability') ?? undefined, reportStatus: query.get('reportStatus') ?? undefined,
    factor: factor && /^R[1-6]$/u.test(factor) ? factor as RiskFactor['code'] : undefined,
    includeHistory: query.get('includeHistory') === 'true' || ['commissioned', 'cancelled'].includes(query.get('stage') ?? ''),
  };
  try {
    return authJson(await readRelationshipGraph(actor, filters, { includeSharedMaterials: query.get('includeSharedMaterials') === 'true' }));
  } catch (error) {
    return authJson({ error: error instanceof DataError ? error.message : 'Сохранённые связи недоступны. Анализ не запускался.' }, error instanceof DataError ? error.status : 503);
  }
}
