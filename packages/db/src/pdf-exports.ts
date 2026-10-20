import { getActiveDatasetSql } from '../../config/src/index.js';
import type { Actor } from '../../domain/src/index.js';
import { getPool } from './client.js';

export interface PdfExportRegistration {
  exportId: string;
  sha256: string;
  exportedAt: string;
  projectId: string;
  projectName: string;
  reportId: string | null;
  reportVersion: number | null;
  authorId: string;
  authorName: string;
  authorRole: Actor['role'];
}

export type RegisteredPdfExport = PdfExportRegistration;

export async function registerPdfExport(input: PdfExportRegistration): Promise<void> {
  await getPool().query(`
    INSERT INTO pdf_exports (export_id, dataset, sha256, project_id, project_name, report_id, report_version, author_id, author_name, author_role, exported_at)
    VALUES ($1, ${getActiveDatasetSql()}, $2, $3, $4, $5, $6, $7, $8, $9, $10)
  `, [input.exportId, input.sha256, input.projectId, input.projectName, input.reportId, input.reportVersion, input.authorId, input.authorName, input.authorRole, input.exportedAt]);
}

export async function findPdfExports(sha256: string): Promise<RegisteredPdfExport[]> {
  const result = await getPool().query<{
    export_id: string; sha256: string; project_id: string; project_name: string; report_id: string | null; report_version: number | null;
    author_id: string; author_name: string; author_role: Actor['role']; exported_at: Date;
  }>(`
    SELECT export_id, sha256, project_id, project_name, report_id, report_version, author_id, author_name, author_role, exported_at
    FROM pdf_exports WHERE dataset=${getActiveDatasetSql()} AND sha256=$1 ORDER BY exported_at DESC, id DESC
  `, [sha256]);
  return result.rows.map(row => ({ exportId: row.export_id, sha256: row.sha256, projectId: row.project_id, projectName: row.project_name,
    reportId: row.report_id, reportVersion: row.report_version, authorId: row.author_id, authorName: row.author_name,
    authorRole: row.author_role, exportedAt: row.exported_at.toISOString() }));
}
