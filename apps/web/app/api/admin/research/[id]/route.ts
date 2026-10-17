import { NextResponse } from 'next/server';
import { readResearchRequest } from '../../../../../../../packages/db/src/research-requests';
import { currentStaff } from '../../../../../lib/auth';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(_request: Request, context: { params: Promise<{ id: string }> }) {
  const actor = await currentStaff();
  if (!actor) return NextResponse.json({ error: 'unauthorized' }, { status: 401 });
  if (actor.role !== 'admin') return NextResponse.json({ error: 'forbidden' }, { status: 403 });
  const { id } = await context.params;
  if (!/^job-[a-f0-9]{40}$/.test(id)) return NextResponse.json({ error: 'not_found' }, { status: 404 });
  const detail = await readResearchRequest(id);
  if (!detail) return NextResponse.json({ error: 'not_found' }, { status: 404 });
  return NextResponse.json(detail, { headers: { 'cache-control': 'private, no-store' } });
}
