import { NextResponse } from "next/server";
import { getPublicMaterialFile } from "@saq/db";
import { readRequestSession } from "../../../../../lib/auth";

export const dynamic = "force-dynamic";
export async function GET(request: Request, context: { params: Promise<{ id: string }> }) {
  const actor = await readRequestSession(request);
  if (!actor) return NextResponse.json({ error: "unauthorized" }, { status: 401, headers: { "Cache-Control": "private, no-store" } });
  const { id } = await context.params;
  const version = new URL(request.url).searchParams.get("version") ?? undefined;
  const file = await getPublicMaterialFile(id, version, actor);
  if (!file) return NextResponse.json({ error: "Saved original is not available" }, { status: 404, headers: { "Cache-Control": "private, no-store" } });
  return new Response(Buffer.from(file.bytes), { headers: { "Content-Type": file.contentType, "Content-Disposition": `attachment; filename*=UTF-8''${encodeURIComponent(file.filename)}`, "X-Content-Type-Options": "nosniff", "Cache-Control": "private, no-store" } });
}
