import { createHash } from "node:crypto";
import { findPdfExports, getProject } from "@saq/db";
import type { RegisteredPdfExport } from "@saq/db";
import { assertCsrf, assertSameOrigin, readRequestSession } from "../../../lib/auth";
import { verifyPdfSignature } from "../../../lib/pdf-signature";
interface VisiblePdfExport {
  exportId: string;
  projectId: string;
  projectName: string;
  reportId: string | null;
  reportVersion: number | null;
  authorName: string;
  authorRole: "admin" | "analyst";
  exportedAt: string;
}

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const MAX_PDF_BYTES = 25 * 1024 * 1024;
const privateHeaders = { "Cache-Control": "private, no-store", "X-Robots-Tag": "noindex, nofollow, noarchive" };

async function readBoundedBody(request: Request): Promise<Uint8Array> {
  const declared = request.headers.get("content-length");
  if (declared !== null && (!/^\d+$/.test(declared) || Number(declared) > MAX_PDF_BYTES)) throw new Error("size");
  const reader = request.body?.getReader();
  if (!reader) throw new Error("empty");
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      size += part.value.byteLength;
      if (size > MAX_PDF_BYTES) {
        await reader.cancel();
        throw new Error("size");
      }
      chunks.push(part.value);
    }
  } finally {
    reader.releaseLock();
  }
  if (!size) throw new Error("empty");
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  return bytes;
}

export async function POST(request: Request): Promise<Response> {
  try { assertSameOrigin(request); }
  catch { return Response.json({ error: "Запрос с другого адреса отклонён" }, { status: 403, headers: privateHeaders }); }
  const actor = await readRequestSession(request);
  if (!actor) return Response.json({ error: "Требуется учётная запись сотрудника" }, { status: 401, headers: privateHeaders });
  try { assertCsrf(request.headers.get("x-csrf-token"), actor); }
  catch { return Response.json({ error: "Недействительный токен запроса" }, { status: 403, headers: privateHeaders }); }
  if (request.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase() !== "application/pdf") {
    return Response.json({ error: "Выберите PDF-файл" }, { status: 415, headers: privateHeaders });
  }
  let bytes: Uint8Array;
  try { bytes = await readBoundedBody(request); }
  catch (error) {
    const tooLarge = error instanceof Error && error.message === "size";
    return Response.json({ error: tooLarge ? "PDF превышает допустимый размер 25 МБ" : "Не удалось прочитать PDF-файл" }, { status: tooLarge ? 413 : 400, headers: privateHeaders });
  }
  if (bytes.byteLength < 5 || Buffer.from(bytes.subarray(0, 5)).toString("ascii") !== "%PDF-") {
    return Response.json({ error: "Выбранный файл не похож на PDF" }, { status: 400, headers: privateHeaders });
  }
  let signatureValid: boolean;
  try { signatureValid = await verifyPdfSignature(bytes); }
  catch { return Response.json({ error: "Сервис проверки PDF временно недоступен" }, { status: 503, headers: privateHeaders }); }
  if (!signatureValid) return Response.json({ valid: false }, { headers: privateHeaders });

  try {
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    const registrations = await findPdfExports(sha256);
    const matches: VisiblePdfExport[] = [];
    for (const registration of registrations) {
      const visible = await getProject(registration.projectId, { readingActor: actor });
      if (visible) matches.push({ exportId: registration.exportId, projectId: registration.projectId, projectName: registration.projectName,
        reportId: registration.reportId, reportVersion: registration.reportVersion, authorName: registration.authorName,
        authorRole: registration.authorRole, exportedAt: registration.exportedAt });
    }
    return Response.json({ valid: true, matches }, { headers: privateHeaders });
  } catch {
    return Response.json({ error: "Не удалось проверить зарегистрированные экспорты" }, { status: 503, headers: privateHeaders });
  }
}
