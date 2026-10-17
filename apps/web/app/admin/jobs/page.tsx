import Link from "next/link";
import { getAdminProjects, getAuditEntries, getJobs, getRegions, getSources } from "@saq/db";
import { AdminForm, Badge, Field, Metadata } from "@saq/ui";
import { AdminNotice, ReasonField } from "../../../components/admin-fields";
import { AgentActivity } from "../../../components/agent-activity";
import { JobDialog } from "../../../components/job-dialog";
import { JobUsage } from "../../../components/job-usage";
import { requireStaff } from "../../../lib/auth";
import { activityViews } from "../../../lib/agent-activity";
import { date, dictionary, href, label, language, one, type SearchValues } from "../../../lib/i18n";

export default async function JobsPage({ searchParams }: { searchParams: Promise<SearchValues> }) {
  const staff = await requireStaff();
  const query = await searchParams;
  const lang = language(query.lang); const t = dictionary(lang);
  const [jobs, regions, sources, entries, catalogue] = await Promise.all([getJobs(), getRegions(), getSources(), getAuditEntries(), getAdminProjects(staff, { includeHistory: true, pageSize: 100 })]);
  const events = activityViews(jobs, entries, catalogue.items, sources, lang);
  const now = Date.now();
  const stats = [{ label: lang === "kz" ? "Іске қосулар" : "Всего запусков", value: jobs.length }, { label: lang === "kz" ? "Орындалып жатыр" : "Выполняются", value: jobs.filter(job => job.status === "running").length }, { label: lang === "kz" ? "Аяқталды" : "Завершены", value: jobs.filter(job => job.status === "completed").length }, { label: lang === "kz" ? "Кезекте" : "В очереди", value: jobs.filter(job => ["queued", "waiting"].includes(job.status)).length }, { label: lang === "kz" ? "Қателер" : "Ошибки", value: jobs.filter(job => job.status === "failed").length }];
  return <main id="main" className="agent-activity-page" lang={lang === "kz" ? "kk" : "ru"}>
    <div className="page-heading"><h1>{lang === "kz" ? "Агент жұмысы" : "Работа агента"}</h1><div className="actions"><Link className="button secondary" href={href("/admin/objects", lang)}>{lang === "kz" ? "Тапсырмалар" : "Поручения"}</Link><Link href={href("/admin/jobs", lang)}>{lang === "kz" ? "Жаңарту" : "Обновить"} ↻</Link></div></div>
    <AdminNotice query={query} lang={lang} />
    <dl className="agent-stats">{stats.map(stat => <div key={stat.label}><dt>{stat.label}</dt><dd>{stat.value}</dd></div>)}</dl>
    <AgentActivity items={events} lang={lang} />
    <section className="panel" id="runs"><h2>{lang === "kz" ? "Іске қосулар" : "Запуски"}</h2>{jobs.length ? <div className="table-scroll"><table className="agent-jobs-table"><thead><tr><th>{lang === "kz" ? "Операция" : "Операция"}</th><th>{t.stage}</th><th>{lang === "kz" ? "Нысан немесе дереккөз" : "Объект или источник"}</th><th>{t.state}</th><th>{lang === "kz" ? "Басталуы мен ұзақтығы" : "Начало и длительность"}</th><th>{t.action}</th></tr></thead><tbody>{jobs.map(job => {
      const project = job.subject?.type === "project" ? catalogue.items.find(item => item.id === job.subject!.id) : undefined;
      const source = sources.find(item => item.id === job.sourceId);
      const documentPreview = job.payload.purpose === "document_preview";
      const kind = label(documentPreview ? "document_preview" : job.kind === "analysis" ? "analysis_job" : job.kind, lang);
      const operation = documentPreview ? kind : typeof job.payload.operation === "string" ? job.payload.operation : job.kind;
      const seconds = job.startedAt ? Math.max(0, Math.floor(((job.finishedAt ? new Date(job.finishedAt).valueOf() : now) - new Date(job.startedAt).valueOf()) / 1000)) : null;
      const result = job.result && typeof job.result === "object" ? job.result as Record<string, unknown> : null;
      const materialIds = result && Array.isArray(result.materials) ? result.materials.filter((id): id is string => typeof id === "string") : [];
      return <tr key={job.id}><td>{documentPreview ? <span>{operation}</span> : <code>{operation}</code>}<small>{job.id}</small></td><td>{job.stage ?? kind}</td><td>{project?.name ?? source?.name ?? job.subject?.id ?? regions.find(region => region.id === job.regionId)?.name ?? t.notEstablished}</td><td><Badge>{label(job.status === "completed" ? "completed_job" : job.status, lang)}</Badge></td><td>{date(job.startedAt ?? job.createdAt, lang)}{seconds !== null && <small>{seconds < 60 ? `${seconds} с` : `${Math.floor(seconds / 60)} мин`}</small>}</td><td><JobDialog title={`${kind} — ${job.id}`} selected={one(query.job) === job.id} label={lang === "kz" ? "Журнал" : "Журнал"}>
        <p className="eyebrow brand-color">{label(job.status === "completed" ? "completed_job" : job.status, lang)}</p><Metadata rows={[{ label: t.progress, value: `${job.progress}% — ${job.stage ?? t.notEstablished}` }, { label: t.attempt, value: `${job.attempts} ${lang === "kz" ? "ішінен" : "из"} ${job.maxAttempts}` }, { label: t.scope, value: project?.name ?? job.subject?.id ?? source?.name ?? job.regionId ?? t.notEstablished }, { label: t.time, value: `${date(job.createdAt, lang)} — ${date(job.finishedAt, lang)}` }, { label: t.schedule, value: date(job.nextRunAt, lang) }, { label: t.dependencies, value: job.dependencies.join(", ") || t.noEntries }, { label: t.version, value: job.inputVersionIds.join(", ") || t.noEntries }, { label: lang === "kz" ? "Шығын бағасы, USD" : "Оценка расходов, USD", value: job.costUsd ?? t.notEstablished }]} />
        <JobUsage result={job.result} lang={lang} />{job.error && <pre className="agent-log">{job.error}</pre>}{!!materialIds.length && <div><h3>{t.materials}</h3><ul>{materialIds.map(id => <li key={id}><Link href={href(`/materials/${encodeURIComponent(id)}`, lang)}>{id} →</Link></li>)}</ul></div>}
        {staff.role === "admin" && <div className="summary-grid">{!(job.kind === "analysis" && job.subject?.type === "project") && ["failed", "cancelled", "waiting", "needs_configuration", "needs_user_action"].includes(job.status) && <AdminForm action="job-retry" csrf={staff.csrf} returnTo="/admin/jobs" lang={lang} submitLabel={t.retry}><input type="hidden" name="id" value={job.id} /><ReasonField lang={lang} /></AdminForm>}{["queued", "running", "waiting"].includes(job.status) && !job.cancelRequested && <AdminForm action="job-cancel" csrf={staff.csrf} returnTo="/admin/jobs" lang={lang} submitLabel={t.cancel}><input type="hidden" name="id" value={job.id} /><ReasonField lang={lang} /></AdminForm>}</div>}
      </JobDialog></td></tr>;
    })}</tbody></table></div> : <p className="muted">{t.noEntries}</p>}</section>
    <details className="panel technical-tools"><summary>{lang === "kz" ? "Тексеруді іске қосу" : "Запустить проверку"}</summary>
      <AdminForm endpoint="/api/work" action="refresh" csrf={staff.csrf} returnTo="/admin/jobs" lang={lang} submitLabel={t.refresh}><div className="form-grid"><Field label={t.action}><select name="kind">{["discovery", "fetch", "extract", "history", "nightly"].map(kind => <option value={kind} key={kind}>{label(kind, lang)}</option>)}</select></Field><Field label={t.scope}><select name="subjectType"><option value="project">{t.project}</option><option value="company">{t.company}</option><option value="material">{t.material}</option></select></Field><Field label={lang === "kz" ? "Нысан ID" : "ID объекта"}><input name="subjectId" /></Field><Field label={t.source}><select name="sourceId"><option value="">{t.notEstablished}</option>{sources.map(source => <option key={source.id} value={source.id}>{source.name}</option>)}</select></Field><Field label={t.region}><select name="regionId"><option value="">{t.notEstablished}</option>{regions.map(region => <option key={region.id} value={region.id}>{lang === "kz" ? region.nameKk : region.name}</option>)}</select></Field></div><ReasonField lang={lang} /></AdminForm>
      <h3>{label("analysis_job", lang)}</h3>
      <AdminForm endpoint="/api/work" action="refresh" csrf={staff.csrf} returnTo="/admin/jobs" lang={lang} submitLabel={t.refresh}><input type="hidden" name="kind" value="analysis" /><div className="form-grid"><Field label={t.scope}><select name="subjectType"><option value="material">{t.material}</option><option value="company">{t.company}</option></select></Field><Field label={lang === "kz" ? "Нысан ID" : "ID объекта"}><input name="subjectId" required /></Field></div><ReasonField lang={lang} /></AdminForm>
    </details>
  </main>;
}
