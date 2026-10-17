import { NextResponse } from 'next/server';
import { createResearchRequest, listResearchRequests, ResearchInputError, type ResearchRequestInput } from '../../../../../../packages/db/src/research-requests';
import { dispatchPendingJobs } from '../../../../../../packages/db/src/queue';
import { assertCsrf, assertSameOrigin, currentStaff } from '../../../../lib/auth';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET() {
  const actor = await currentStaff();
  if (!actor) return NextResponse.json({ error: 'unauthorized' }, { status: 401 });
  if (actor.role !== 'admin') return NextResponse.json({ error: 'forbidden' }, { status: 403 });
  return NextResponse.json({ items: await listResearchRequests() }, { headers: { 'cache-control': 'private, no-store' } });
}

export async function POST(request: Request) {
  try { assertSameOrigin(request); } catch { return NextResponse.json({ error: 'forbidden' }, { status: 403 }); }
  const actor = await currentStaff();
  if (!actor) return NextResponse.json({ error: 'unauthorized' }, { status: 401 });
  if (actor.role !== 'admin') return NextResponse.json({ error: 'forbidden' }, { status: 403 });
  try {
    if (!request.headers.get('content-type')?.toLowerCase().startsWith('application/json')) return NextResponse.json({ error: 'Требуется JSON' }, { status: 415 });
    const reader = request.body?.getReader();
    if (!reader) throw new ResearchInputError('Пустой запрос');
    const chunks: Uint8Array[] = []; let size = 0;
    try {
      for (;;) {
        const part = await reader.read();
        if (part.done) break;
        size += part.value.byteLength;
        if (size > 48 * 1024) { await reader.cancel(); return NextResponse.json({ error: 'Слишком большой запрос' }, { status: 413 }); }
        chunks.push(part.value);
      }
    } finally { reader.releaseLock(); }
    let body: unknown;
    try { body = JSON.parse(Buffer.concat(chunks, size).toString('utf8')); } catch { throw new ResearchInputError('Некорректный JSON'); }
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new ResearchInputError('Требуется объект запроса');
    const { csrf, ...input } = body as Record<string, unknown>;
    try { assertCsrf(typeof csrf === 'string' ? csrf : null, actor); } catch { return NextResponse.json({ error: 'forbidden' }, { status: 403 }); }
    const accepted = await createResearchRequest(actor, input as unknown as ResearchRequestInput);
    // Persistence is authoritative. A temporarily unavailable Redis is recovered by the collector dispatcher.
    try { await dispatchPendingJobs(); } catch { console.error('Не удалось немедленно доставить сохраненный запрос исследования в очередь'); }
    return NextResponse.json(accepted, { status: 202, headers: { 'cache-control': 'private, no-store', location: accepted.statusUrl } });
  } catch (error) {
    if (error instanceof ResearchInputError) return NextResponse.json({ error: error.message }, { status: 400 });
    console.error('Не удалось сохранить запрос исследования');
    return NextResponse.json({ error: 'Не удалось сохранить запрос исследования. Проверьте доступность базы данных.' }, { status: 503 });
  }
}
