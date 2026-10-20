import { createHash, randomUUID } from "node:crypto";
import { registerPdfExport } from "@saq/db";
import { getMaterial, getMaterialsForReport, getProject, listAcceptedProjectImages, readPublicProjectImage } from "@saq/db";
import { signPdf } from "../../../../../lib/pdf-signature";
import type { Material } from "@saq/domain";
import { assertCsrf, assertSameOrigin, authJson, readRequestSession } from "../../../../../lib/auth";
import { requestWebOrigin } from "../../../../../lib/host-policy";
import { renderProjectPdf, type ProjectPdfImage } from "../../../../../lib/project-pdf";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type PdfExportStage = "read" | "render" | "stamp" | "sign" | "register";

function safeErrorLabel(value: unknown): string | undefined {
  return typeof value === "string" && /^[A-Za-z0-9_.-]{1,64}$/.test(value) ? value : undefined;
}

export async function POST(request: Request, { params }: { params: Promise<{ projectId: string }> }): Promise<Response> {
  try { assertSameOrigin(request); }
  catch { return authJson({ error: "Запрос с другого адреса отклонён" }, 403); }
  const actor = await readRequestSession(request);
  if (!actor) return authJson({ error: "Требуется учётная запись сотрудника" }, 401);
  let form: FormData;
  try { form = await request.formData(); }
  catch { return authJson({ error: "Некорректная форма запроса" }, 400); }
  try { assertCsrf(form.get("csrf"), actor); }
  catch { return authJson({ error: "Недействительный токен запроса" }, 403); }
  const origin = requestWebOrigin(request.headers);
  if (!origin) return authJson({ error: "Объект не найден" }, 404);
  const { projectId } = await params;
  let stage: PdfExportStage = "read";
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
    const report = project.report.report;
    const exportId = randomUUID();
    const exportedAt = new Date().toISOString();
    stage = "render";
    const result = await renderProjectPdf({
      project, materials: [...materials.values()], images, origin: origin.origin, capturedAt: exportedAt,
      reportStamp: { exportId, exportDate: exportedAt,
        report: report ? { id: report.id, version: report.version, generatedAt: report.generatedAt } : null,
        authorName: actor.name, authorRole: actor.role },
      onPdfPhase: phase => { stage = phase; },
    });
    stage = "sign";
    const pdf = await signPdf(result.pdf, exportId);
    const sha256 = createHash("sha256").update(pdf).digest("hex");
    stage = "register";
    await registerPdfExport({ exportId, exportedAt, sha256, projectId: project.id, projectName: project.name,
      reportId: report?.id ?? null, reportVersion: report?.version ?? null, authorId: actor.id, authorName: actor.name, authorRole: actor.role });
    const filename = encodeURIComponent(`${project.name} — SAQ QURYLYS.pdf`).replaceAll("'", "%27").replaceAll("(", "%28").replaceAll(")", "%29");
    return new Response(pdf as BodyInit, { headers: {
      "Content-Type": "application/pdf",
      "Content-Length": String(pdf.byteLength),
      "Content-Disposition": `attachment; filename="saq-qurylys-project.pdf"; filename*=UTF-8''${filename}`,
      "Cache-Control": "private, no-store",
      "X-Content-Type-Options": "nosniff",
      "X-Robots-Tag": "noindex, nofollow, noarchive",
    } });
  } catch (error) {
    const details = error && typeof error === "object" ? error as { code?: unknown } : {};
    const errorType = safeErrorLabel(error instanceof Error ? error.constructor.name : typeof error) ?? "Unknown";
    const code = safeErrorLabel(details.code);
    console.error("PDF export failed", { stage, errorType, ...(code ? { code } : {}) });
    return authJson({ error: "Не удалось сформировать PDF из сохранённых данных" }, 503);
  }
}
