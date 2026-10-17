import { NextResponse } from 'next/server';
import { getActiveDataset } from '@saq/config';
import { getProject, getRegions, listAcceptedProjectImages } from '@saq/db';
import { demoProjectGallery } from '../../../../lib/gallery';
import { readRequestSession } from '../../../../lib/auth';

export const dynamic = 'force-dynamic';

/** Image addresses are present only when current publication permission covers the canonical original. */
export async function GET(request: Request, context: { params: Promise<{ projectId: string }> }) {
  if (!await readRequestSession(request)) return NextResponse.json({ error: 'unauthorized' }, { status: 401, headers: { 'Cache-Control': 'private, no-store' } });
  const { projectId } = await context.params;
  const query = new URL(request.url).searchParams;
  try {
    const project = await getProject(projectId);
    if (project && project.identityStatus === 'confirmed' && !project.redirectedTo) {
      const demo = demoProjectGallery(project, Number(query.get('page')) || 1, Number(query.get('pageSize')) || 24);
      if (demo) return NextResponse.json(demo, { headers: { 'Cache-Control': 'private, no-store' } });
    }
    if (!project || project.synthetic || project.dataset !== getActiveDataset() || project.identityStatus !== 'confirmed' || project.redirectedTo) {
      return NextResponse.json({ error: 'not_found' },{ status: 404, headers: { 'Cache-Control': 'private, no-store' } });
    }
    const regions = await getRegions();
    if (!regions.some(region => region.id === project.regionId && region.publicEnabled)
      || !regions.some(region => region.id === project.cityId && region.publicEnabled)) {
      return NextResponse.json({ error: 'not_found' },{ status: 404, headers: { 'Cache-Control': 'private, no-store' } });
    }
    const result = await listAcceptedProjectImages(projectId,{ page: Number(query.get('page')) || 1, pageSize: Number(query.get('pageSize')) || 24 });
    return NextResponse.json(result,{ headers: { 'Cache-Control': 'private, no-store' } });
  } catch {
    return NextResponse.json({ error: 'Сохранённые изображения недоступны. Новая обработка не запускалась.' },{ status: 503, headers: { 'Cache-Control': 'private, no-store' } });
  }
}
