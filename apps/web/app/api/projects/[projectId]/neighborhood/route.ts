import { NextResponse } from 'next/server';
import { getProject, getRegions, readProjectNeighborhood } from '@saq/db';

export const dynamic = 'force-dynamic';

/** This endpoint publishes saved institutional facts; it never starts provider collection or AI. */
export async function GET(_request: Request, context: { params: Promise<{ projectId: string }> }) {
  const { projectId } = await context.params;
  try {
    const project = await getProject(projectId);
    if (!project || project.synthetic || project.dataset !== 'production' || project.identityStatus !== 'confirmed' || project.redirectedTo) {
      return NextResponse.json({ error: 'not_found' }, { status: 404 });
    }
    const regions = await getRegions();
    if (!regions.some(region => region.id === project.regionId && region.publicEnabled)
      || !regions.some(region => region.id === project.cityId && region.publicEnabled)) {
      return NextResponse.json({ error: 'not_found' }, { status: 404 });
    }
    const result = await readProjectNeighborhood(projectId);
    if (!result) return NextResponse.json({ error: 'not_found' }, { status: 404 });
    return NextResponse.json(result, { headers: { 'Cache-Control': 'no-store' } });
  } catch {
    return NextResponse.json({ error: 'Сохранённые данные окружения недоступны.' }, { status: 503, headers: { 'Cache-Control': 'no-store' } });
  }
}
