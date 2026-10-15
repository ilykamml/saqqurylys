import "server-only";

export class InputError extends Error {}

export async function readForm(request: Request, maxBytes = 16 * 1024 * 1024): Promise<FormData> {
  if (Number(request.headers.get("content-length")) > maxBytes) throw new InputError("Слишком большой запрос");
  const reader = request.body?.getReader();
  if (!reader) throw new InputError("Пустой запрос");
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const result = await reader.read();
      if (result.done) break;
      size += result.value.byteLength;
      if (size > maxBytes) { await reader.cancel(); throw new InputError("Слишком большой запрос"); }
      chunks.push(result.value);
    }
  } finally { reader.releaseLock(); }
  const bytes = Buffer.concat(chunks, size);
  return new Response(bytes, { headers: { "content-type": request.headers.get("content-type") ?? "" } }).formData();
}
