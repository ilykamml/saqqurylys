import { NextResponse } from 'next/server';
import { getActiveDataset } from '@saq/config';
import { getProject, getRegions, readProjectNeighborhood } from '@saq/db';
import { readRequestSession } from '../../../../../lib/auth';

export const dynamic = 'force-dynamic';

/** This endpoint publishes saved institutional facts; it never starts provider collection or AI. */
export async function GET(_request: Request, context: { params: Promise<{ projectId: string }> }) {
  if (!await readRequestSession(_request)) return NextResponse.json({ error: 'unauthorized' }, { status: 401, headers: { 'Cache-Control': 'private, no-store' } });
  const { projectId } = await context.params;
  try {
    const project = await getProject(projectId);
    if (!project || project.synthetic || project.dataset !== getActiveDataset() || project.identityStatus !== 'confirmed' || project.redirectedTo) {
      return NextResponse.json({ error: 'not_found' }, { status: 404, headers: { 'Cache-Control': 'private, no-store' } });
    }
    const regions = await getRegions();
    if (!regions.some(region => region.id === project.regionId && region.publicEnabled)
      || !regions.some(region => region.id === project.cityId && region.publicEnabled)) {
      return NextResponse.json({ error: 'not_found' }, { status: 404, headers: { 'Cache-Control': 'private, no-store' } });
    }
    const result = await readProjectNeighborhood(projectId);
    if (!result) return NextResponse.json({ error: 'not_found' }, { status: 404, headers: { 'Cache-Control': 'private, no-store' } });
    return NextResponse.json(result, { headers: { 'Cache-Control': 'private, no-store' } });
  } catch {
    return NextResponse.json({ error: 'Сохранённые данные окружения недоступны.' }, { status: 503, headers: { 'Cache-Control': 'private, no-store' } });
  }
}
