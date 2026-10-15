import { readFile } from "node:fs/promises";
import { findPackageJSON } from "node:module";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";

export const runtime = "nodejs";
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
  const { name } = await params;
  if (!Object.hasOwn(assets, name)) return new Response("Not found", { status: 404 });
  const bytes = await readFile(assets[name]!);
  return new Response(new Uint8Array(bytes.buffer as ArrayBuffer, bytes.byteOffset, bytes.byteLength), { headers: { "Content-Type": "text/javascript; charset=utf-8", "Cache-Control": "public, max-age=0, must-revalidate", "X-Content-Type-Options": "nosniff" } });
}
