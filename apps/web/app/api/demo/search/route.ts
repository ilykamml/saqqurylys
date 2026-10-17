import { previewSearchSchema, searchPreview, type PreviewEvent } from '../../../../../collector/src/search-preview';
import { currentStaff } from '../../../../lib/auth';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 300;

/** Staff-only, read-only live source preview. Query parameters cannot select a source, URL, credentials or write operation. */
export async function GET(request: Request) {
  if (!(await currentStaff())) return Response.json({ error: 'unauthorized' }, { status: 401 });
  if (request.url.length > 1_024) return Response.json({ error: 'Запрос слишком длинный' }, { status: 400 });
  const params = new URL(request.url).searchParams;
  if ([...params.keys()].some(key => key !== 'query') || params.getAll('query').length !== 1) {
    return Response.json({ error: 'Укажите только название ЖК или БИН в поле query' }, { status: 400 });
  }
  const input = previewSearchSchema.safeParse({ query: params.get('query') });
  if (!input.success) return Response.json({ error: 'Укажите название ЖК или точный 12-значный БИН юридического лица, без URL' }, { status: 400 });
  const abort = new AbortController();
  const onAbort = () => abort.abort(request.signal.reason);
  request.signal.addEventListener('abort', onAbort, { once: true });
  if (request.signal.aborted) onAbort();
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const emit = (event: PreviewEvent) => {
        if (!abort.signal.aborted) controller.enqueue(encoder.encode(`${JSON.stringify(event)}\n`));
      };
      void searchPreview(input.data.query, emit, abort.signal).catch(() => {
        if (!abort.signal.aborted) emit({ type: 'error', message: 'Живой поиск недоступен, проверьте подключение к БД, справочники источников и конфигурацию активного города' });
      }).finally(() => {
        request.signal.removeEventListener('abort', onAbort);
        if (!abort.signal.aborted) controller.close();
      });
    },
    cancel(reason) {
      request.signal.removeEventListener('abort', onAbort);
      abort.abort(reason);
    },
  });
  return new Response(stream, { headers: {
    'Content-Type': 'application/x-ndjson; charset=utf-8',
    'Cache-Control': 'private, no-store, no-transform',
    'X-Accel-Buffering': 'no',
    'X-Content-Type-Options': 'nosniff',
  } });
}
