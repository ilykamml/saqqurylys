import { readFile } from "node:fs/promises";
import { findPackageJSON } from "node:module";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { readRequestSession } from "../../../lib/auth";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
const packageJson = findPackageJSON("maplibre-gl", pathToFileURL(join(process.cwd(), "package.json")).href);
if (!packageJson) throw new Error("MapLibre package is unavailable");
const packageDirectory = dirname(packageJson);
const assets: Record<string, string> = {
  "maplibre-gl-worker.mjs": join(packageDirectory, "dist", "maplibre-gl-worker.mjs"),
  "maplibre-gl-shared.mjs": join(packageDirectory, "dist", "maplibre-gl-shared.mjs"),
};

// MapLibre 6 workers import the shared module relative to their own URL.
// Serve only these packaged modules; never accept a filesystem path from the URL.
export async function GET(_request: Request, { params }: { params: Promise<{ name: string }> }) {
  if (!await readRequestSession(_request)) return Response.json({ error: "unauthorized" }, { status: 401, headers: { "Cache-Control": "private, no-store" } });
  const { name } = await params;
  if (!Object.hasOwn(assets, name)) return new Response("Not found", { status: 404, headers: { "Cache-Control": "private, no-store" } });
  const bytes = await readFile(assets[name]!);
  return new Response(new Uint8Array(bytes.buffer as ArrayBuffer, bytes.byteOffset, bytes.byteLength), { headers: { "Content-Type": "text/javascript; charset=utf-8", "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff" } });
}
