import { NextResponse } from "next/server";
import { getPublicMaterialFile } from "@saq/db";

export const dynamic = "force-dynamic";
export async function GET(request: Request, context: { params: Promise<{ id: string }> }) {
  const { id } = await context.params;
  const version = new URL(request.url).searchParams.get("version") ?? undefined;
  const file = await getPublicMaterialFile(id, version);
  if (!file) return NextResponse.json({ error: "Public original is not available" }, { status: 404 });
  return new Response(Buffer.from(file.bytes), { headers: { "Content-Type": file.contentType, "Content-Disposition": `attachment; filename*=UTF-8''${encodeURIComponent(file.filename)}`, "X-Content-Type-Options": "nosniff", "Cache-Control": "private, no-store" } });
}
