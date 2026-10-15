import { getJobs, getRegions, getSources } from "@saq/db";
import { AdminForm, Badge, Field, Metadata, Panel } from "@saq/ui";
import { AdminNotice, ReasonField } from "../../../components/admin-fields";
import { JobUsage } from "../../../components/job-usage";
import { requireStaff } from "../../../lib/auth";
import { date, dictionary, label, language, type SearchValues } from "../../../lib/i18n";

export default async function JobsPage({ searchParams }: { searchParams: Promise<SearchValues> }) {
  const staff = await requireStaff();
  const query = await searchParams;
  const lang = language(query.lang);
  const t = dictionary(lang);
  const [jobs, regions, sources] = await Promise.all([getJobs(), getRegions(), getSources()]);
  return <main id="main" lang={lang === "kz" ? "kk" : "ru"}>
    <h1>{t.jobs}</h1>
    <p>{t.jobHint}</p>
    <AdminNotice query={query} lang={lang} />
    <Panel title={t.refresh}>
      <AdminForm action="refresh" csrf={staff.csrf} returnTo="/admin/jobs" lang={lang} submitLabel={t.refresh}>
        <div className="form-grid">
          <Field label={t.action}><select name="kind">{["discovery", "fetch", "extract", "analysis", "history", "nightly"].map(kind => <option value={kind} key={kind}>{label(kind === "analysis" ? "analysis_job" : kind, lang)}</option>)}</select></Field>
          <Field label={t.scope}><select name="subjectType"><option value="project">{t.project}</option><option value="company">{t.company}</option><option value="material">{t.material}</option></select></Field>
          <Field label={lang === "kz" ? "Субъект ID, қажет болса" : "ID субъекта, если применимо"}><input name="subjectId" /></Field>
          <Field label={t.source}><select name="sourceId"><option value="">{t.notEstablished}</option>{sources.map(source => <option key={source.id} value={source.id}>{source.name}</option>)}</select></Field>
          <Field label={t.region}><select name="regionId"><option value="">{t.notEstablished}</option>{regions.map(region => <option key={region.id} value={region.id}>{lang === "kz" ? region.nameKk : region.name}</option>)}</select></Field>
        </div>
        <ReasonField lang={lang} />
      </AdminForm>
    </Panel>
    {jobs.length ? jobs.map(job => <Panel key={job.id} title={`${label(job.kind === "analysis" ? "analysis_job" : job.kind, lang)} — ${job.id}`}>
      <Badge>{label(job.status === "completed" ? "completed_job" : job.status, lang)}</Badge>
      <Metadata rows={[
        { label: t.progress, value: `${job.progress}% — ${job.stage ?? t.notEstablished}` },
        { label: t.attempt, value: `${job.attempts} ${lang === "kz" ? "ішінен" : "из"} ${job.maxAttempts}` },
        { label: t.scope, value: job.subject ? `${label(job.subject.type, lang)}: ${job.subject.id}` : job.regionId ?? job.sourceId ?? t.notEstablished },
        { label: t.time, value: `${date(job.createdAt, lang)} — ${date(job.finishedAt, lang)}` },
        { label: t.schedule, value: date(job.nextRunAt, lang) },
        { label: t.dependencies, value: job.dependencies.join(", ") || t.noEntries },
        { label: t.version, value: job.inputVersionIds.join(", ") || t.noEntries },
        { label: lang === "kz" ? "Бапталған тариф бойынша шығын бағасы, USD" : "Оценка расходов по настроенным тарифам, USD", value: job.costUsd ?? t.notEstablished },
      ]} />
      <JobUsage result={job.result} lang={lang} />
      {job.costUsd === 0 && <p className="muted">{lang === "kz" ? "Нөлдік қосымша шығын токен тұтынылмағанын немесе қызметтің түгел тегін екенін білдірмейді." : "Нулевая дополнительная стоимость не означает отсутствие расхода токенов или полную бесплатность сервиса."}</p>}
      {job.error && <p className="notice error">{job.error}</p>}
      {staff.role === "admin" && <div className="summary-grid">
        {["failed", "cancelled", "waiting", "needs_configuration", "needs_user_action"].includes(job.status) && <AdminForm action="job-retry" csrf={staff.csrf} returnTo="/admin/jobs" lang={lang} submitLabel={t.retry}>
          <input type="hidden" name="id" value={job.id} /><ReasonField lang={lang} />
        </AdminForm>}
        {["queued", "running", "waiting"].includes(job.status) && !job.cancelRequested && <AdminForm action="job-cancel" csrf={staff.csrf} returnTo="/admin/jobs" lang={lang} submitLabel={t.cancel}>
          <input type="hidden" name="id" value={job.id} /><ReasonField lang={lang} />
        </AdminForm>}
      </div>}
    </Panel>) : <p>{t.noEntries}</p>}
  </main>;
}
