import "server-only";
import { listAcceptedProjectImages } from "@saq/db";
import type { AcceptedProjectImage } from "@saq/db";
import type { ProjectSummary } from "@saq/domain";
import { getActiveDataset, getConfig } from "@saq/config";
import { DEMO_ASSET_SETS } from "../../../packages/domain/src/demo-assets";

type GalleryImage = Pick<AcceptedProjectImage, "id" | "width" | "height" | "category" | "publication" | "imageUrl" | "origins">;
export interface GalleryPage { items: GalleryImage[]; total: number; page: number; pageSize: number; unavailable: boolean }

export function demoProjectGallery(project: Pick<ProjectSummary, "id" | "synthetic" | "dataset">, requestedPage = 1, requestedSize = 24): GalleryPage | null {
  if (!getConfig().demoMode || project.synthetic !== true || project.dataset !== "demo") return null;
  const set = DEMO_ASSET_SETS.find(item => item.projectId === project.id);
  if (!set) return null;
  const page = Number.isSafeInteger(requestedPage) && requestedPage > 0 ? requestedPage : 1;
  const pageSize = Number.isFinite(requestedSize) ? Math.min(100, Math.max(1, Math.floor(requestedSize))) : 24;
  return {
    items: set.photos.slice((page - 1) * pageSize, page * pageSize).map(photo => ({
      id: `demo-photo-${photo.sha256}`, width: photo.width, height: photo.height, category: "render",
      publication: "public", imageUrl: photo.imageUrl,
      origins: [{ sourceId: "demo-authored", sourceName: photo.caption, sourceUrl: photo.imageUrl, rights: "Вымышленное демонстрационное изображение", observedAt: "" }],
    })),
    total: set.photos.length, page, pageSize, unavailable: false,
  };
}
export async function projectGallery(project: Pick<ProjectSummary, "id" | "synthetic" | "dataset">, { pageSize = 24, publicOnly = false }: { pageSize?: number; publicOnly?: boolean } = {}): Promise<GalleryPage> {
  const demo = demoProjectGallery(project, 1, pageSize);
  if (demo) return demo;
  if (project.synthetic || project.dataset !== getActiveDataset()) return { items: [], total: 0, page: 1, pageSize, unavailable: false };
  try { return { ...await listAcceptedProjectImages(project.id, { pageSize, publicOnly }), unavailable: false }; }
  catch { return { items: [], total: 0, page: 1, pageSize, unavailable: true }; }
}
