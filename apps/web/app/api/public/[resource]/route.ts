import { NextResponse } from "next/server";
import { compareProjects, DataError, getCatalog, getCompany, getMaterial, getProject, getRegions, getReport } from "@saq/db";
import { getUnseenProjectUpdates } from "@saq/db";
import type { RiskFactor } from "@saq/domain";
import { projectGallery } from "../../../../lib/gallery";
import { readRequestSession } from "../../../../lib/auth";

export const dynamic = "force-dynamic";
export async function GET(request: Request, context: { params: Promise<{ resource: string }> }) {
  const actor = await readRequestSession(request);
  if (!actor) return NextResponse.json({ error: "unauthorized" }, { status: 401, headers: { "Cache-Control": "private, no-store" } });
  const { resource } = await context.params;
  const query = new URL(request.url).searchParams;
  const id = query.get("id") ?? "";
  const factor = query.get("factor");
  let result: unknown;
  try {
    switch (resource) {
      case "catalogue": {
        if (query.has("unseenIds")) {
          const ids = [...new Set(query.getAll("unseenIds"))];
          if (ids.length > 100 || ids.some(value => !value || value.length > 200)) throw new DataError("Недопустимый список проектов");
          result = { unseen: await getUnseenProjectUpdates(actor, ids) };
          break;
        }
        const catalogue = await getCatalog({ q: query.get("q")?.slice(0, 200), regionId: query.get("regionId") ?? undefined, cityId: query.get("cityId") ?? undefined, stage: query.get("stage") ?? undefined, zone: query.get("zone") ?? undefined, basis: query.get("basis") ?? undefined, dataAvailability: query.get("dataAvailability") ?? undefined, reportStatus: query.get("reportStatus") ?? undefined, sort: query.get("sort") === "updated_asc" ? "updated_asc" : "updated_desc", factor: factor && /^R[1-6]$/.test(factor) ? factor as RiskFactor["code"] : undefined, includeHistory: query.get("includeHistory") === "true" || ["commissioned", "cancelled"].includes(query.get("stage") ?? ""), page: Math.max(1, Number(query.get("page")) || 1), pageSize: Math.min(50, Math.max(1, Number(query.get("pageSize")) || 12)) }, { includeDrafts: true });
        result = query.get("withImages") === "true" ? { ...catalogue, items: await Promise.all(catalogue.items.map(async item => {
          const cover = (await projectGallery(item, { pageSize: 1, publicOnly: true })).items.find(image => image.imageUrl);
          return { ...item, coverImage: cover?.imageUrl ?? null, coverWidth: cover?.width, coverHeight: cover?.height };
        })) } : catalogue;
        const unseen = await getUnseenProjectUpdates(actor, catalogue.items.map(item => item.id));
        const page = result as typeof catalogue;
        result = { ...page, items: page.items.map(item => ({ ...item, unseen: unseen[item.id] })) };
        break;
      }
      case "projects": {
        const project = id ? await getProject(id) : null;
        result = project?.identityStatus === "confirmed" ? project : null;
        break;
      }
      case "companies": result = id ? await getCompany(id) : null; break;
      case "materials": result = id ? await getMaterial(id, { versionId: query.get("version") ?? undefined, includeReading: true, readingActor: actor }) : null; break;
      case "reports": result = id ? await getReport(id) : null; break;
      case "regions": result = (await getRegions()).filter(region => region.publicEnabled); break;
      case "compare": {
        const ids = [...new Set(query.getAll("ids").flatMap(value => value.split(",")).filter(Boolean))];
        if (ids.length < 2 || ids.length > 4) return NextResponse.json({ error: "Choose 2 to 4 projects" }, { status: 400, headers: { "Cache-Control": "private, no-store" } });
        result = await compareProjects(ids); break;
      }
      default: return NextResponse.json({ error: "not_found" }, { status: 404, headers: { "Cache-Control": "private, no-store" } });
    }
    return result === null ? NextResponse.json({ error: "not_found" }, { status: 404, headers: { "Cache-Control": "private, no-store" } }) : NextResponse.json(result, { headers: { "Cache-Control": "private, no-store" } });
  } catch (error) { return NextResponse.json({ error: error instanceof DataError ? error.message : "Сохраненные данные недоступны. Анализ не запускался." }, { status: error instanceof DataError ? error.status : 503, headers: { "Cache-Control": "private, no-store" } }); }
}
