import { getMaterial, getMaterialsForReport, getProject, listAcceptedProjectImages, readPublicProjectImage } from "@saq/db";
import type { Material } from "@saq/domain";
import { authJson, readRequestSession } from "../../../../../lib/auth";
import { requestWebOrigin } from "../../../../../lib/host-policy";
import { renderProjectPdf, type ProjectPdfImage } from "../../../../../lib/project-pdf";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: Request, { params }: { params: Promise<{ projectId: string }> }): Promise<Response> {
  const actor = await readRequestSession(request);
  if (!actor) return authJson({ error: "Требуется учётная запись сотрудника" }, 401);
  const origin = requestWebOrigin(request.headers);
  if (!origin) return authJson({ error: "Объект не найден" }, 404);
  const { projectId } = await params;
  try {
    const project = await getProject(projectId, { readingActor: actor });
    if (!project) return authJson({ error: "Объект не найден" }, 404);
    const ids = new Set([...project.materialIds, ...(project.acquiredMaterialIds ?? []), ...project.timeline.flatMap(event => event.materialIds),
      ...(project.overview?.sections.flatMap(section => section.claims.flatMap(claim => claim.sources.map(source => source.materialId))) ?? []),
      ...(project.overview?.contradictions.flatMap(claim => claim.sources.map(source => source.materialId)) ?? [])]);
    const materials = new Map<string, Material>();
    for (const id of ids) {
      const material = await getMaterial(id, { readingActor: actor });
      if (material) materials.set(id, material);
    }
    if (project.report.report) for (const material of await getMaterialsForReport(project.report.report.id, actor)) {
      if (!materials.has(material.id)) materials.set(material.id, material);
    }
    const images: ProjectPdfImage[] = [];
    for (let page = 1; ; page++) {
      const gallery = await listAcceptedProjectImages(projectId, { page, pageSize: 100 });
      for (const item of gallery.items) {
        const saved = await readPublicProjectImage(projectId, item.id, actor);
        if (saved) images.push({ id: item.id, dataUri: `data:${saved.mediaType};base64,${Buffer.from(saved.bytes).toString("base64")}`,
          category: item.category, width: item.width, height: item.height, origins: item.origins });
      }
      if (gallery.page * gallery.pageSize >= gallery.total) break;
    }
    const result = await renderProjectPdf({ project, materials: [...materials.values()], images, origin: origin.origin, capturedAt: new Date().toISOString() });
    const filename = encodeURIComponent(`${project.name} — SAQ QURYLYS.pdf`).replaceAll("'", "%27").replaceAll("(", "%28").replaceAll(")", "%29");
    return new Response(result.pdf as BodyInit, { headers: {
      "Content-Type": "application/pdf",
      "Content-Length": String(result.pdf.byteLength),
      "Content-Disposition": `attachment; filename="saq-qurylys-project.pdf"; filename*=UTF-8''${filename}`,
      "Cache-Control": "private, no-store",
      "X-Content-Type-Options": "nosniff",
      "X-Robots-Tag": "noindex, nofollow, noarchive",
    } });
  } catch {
    return authJson({ error: "Не удалось сформировать PDF из сохранённых данных" }, 503);
  }
}
