import "server-only";
import { listAcceptedProjectImages } from "@saq/db";
import type { AcceptedProjectImage } from "@saq/db";
import type { ProjectSummary } from "@saq/domain";

export interface GalleryPage { items: AcceptedProjectImage[]; total: number; page: number; pageSize: number; unavailable: boolean }
export async function projectGallery(project: Pick<ProjectSummary, "id" | "synthetic" | "dataset">, pageSize = 24): Promise<GalleryPage> {
  if (project.synthetic || project.dataset !== "production") return { items: [], total: 0, page: 1, pageSize, unavailable: false };
  try { return { ...await listAcceptedProjectImages(project.id, { pageSize }), unavailable: false }; }
  catch { return { items: [], total: 0, page: 1, pageSize, unavailable: true }; }
}
