import { readPublicDocumentPreviewPage } from "@saq/db";
import { readRequestSession } from "../../../../../../../lib/auth";

export const dynamic = "force-dynamic";

export async function GET(_request: Request, context: { params: Promise<{ id: string; versionId: string; pageNumber: string }> }) {
  if (!await readRequestSession(_request)) return Response.json({ error: "unauthorized" }, { status: 401, headers: { "Cache-Control": "private, no-store" } });
  const { id, versionId, pageNumber } = await context.params;
  const page = Number(pageNumber);
  if (!Number.isSafeInteger(page) || page < 1 || String(page) !== pageNumber) return Response.json({ error: "not_found" }, { status: 404, headers: { "Cache-Control": "private, no-store" } });
  try {
    const image = await readPublicDocumentPreviewPage(id, versionId, page);
    if (!image) return Response.json({ error: "not_found" }, { status: 404, headers: { "Cache-Control": "private, no-store" } });
    return new Response(image.bytes as BodyInit, { headers: {
      "Content-Type": image.mediaType,
      "Content-Length": String(image.bytes.byteLength),
      "Cache-Control": "private, no-store",
      "X-Content-Type-Options": "nosniff",
    } });
  } catch {
    return Response.json({ error: "Страница документа недоступна" }, { status: 503, headers: { "Cache-Control": "private, no-store" } });
  }
}
