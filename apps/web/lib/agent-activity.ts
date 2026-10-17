import type { AuditEntry, DurableJob, ProjectSummary, Source } from "@saq/domain";
import { href, label, type Language } from "./i18n";

export interface ActivityItem { id: string; at: string; action: string; name: string; scope: string; actor: string; performer: string; code: string; state: string; category: "collection" | "project" | "report" | "change" | "error"; message: string; subjectHref?: string; jobHref?: string; progress?: number }
export function activityViews(jobs: DurableJob[], entries: AuditEntry[], projects: ProjectSummary[], sources: Pick<Source, "id" | "name">[], lang: Language): ActivityItem[] {
  const jobEvents: ActivityItem[] = jobs.map(job => {
    const project = job.subject?.type === "project" ? projects.find(item => item.id === job.subject!.id) : undefined;
    const source = sources.find(item => item.id === job.sourceId);
    const kind = label(job.payload.purpose === "document_preview" ? "document_preview" : job.kind === "analysis" ? "analysis_job" : job.kind, lang);
    const state = label(job.status === "completed" ? "completed_job" : job.status, lang);
    return { id: `job-${job.id}`, at: job.finishedAt ?? job.startedAt ?? job.createdAt, action: `${kind} — ${state.toLocaleLowerCase("ru")}`, name: project?.name ?? source?.name ?? job.subject?.id ?? job.id, scope: project?.city ?? source?.name ?? "", actor: lang === "kz" ? "Сервис" : "Сервис", performer: "system", code: typeof job.payload.operation === "string" ? job.payload.operation : job.kind, state: job.status, category: job.status === "failed" ? "error" : job.kind === "analysis" ? "report" : "collection", message: job.error ?? job.stage ?? state, subjectHref: job.subject ? href(`/${job.subject.type === "company" ? "companies" : job.subject.type === "material" ? "materials" : "projects"}/${encodeURIComponent(job.subject.id)}`, lang) : undefined, jobHref: href("/admin/jobs", lang, { job: job.id }), progress: job.progress };
  });
  const auditEvents: ActivityItem[] = entries.map(entry => {
    const project = entry.subjectType === "project" ? projects.find(item => item.id === entry.subjectId) : undefined;
    const source = sources.find(item => item.id === entry.subjectId);
    const target = entry.subjectType === "project" ? "projects" : entry.subjectType === "company" ? "companies" : entry.subjectType === "material" ? "materials" : null;
    return { id: `audit-${entry.id}`, at: entry.createdAt, action: entry.action === "research-request" ? (lang === "kz" ? "Зерттеу тапсырылды" : "Поручено исследование") : label(entry.action, lang), name: project?.name ?? source?.name ?? entry.subjectId, scope: label(entry.subjectType, lang), actor: entry.actorId, performer: entry.actorRole, code: entry.action, state: "recorded", category: /create_project|research-request/.test(entry.action) ? "project" : /material/.test(entry.action) ? "collection" : "change", message: entry.reason, subjectHref: target ? href(`/${target}/${encodeURIComponent(entry.subjectId)}`, lang) : undefined, jobHref: entry.subjectType === "job" ? href("/admin/jobs", lang, { job: entry.subjectId }) : undefined };
  });
  return [...jobEvents, ...auditEvents].sort((left, right) => right.at.localeCompare(left.at));
}
