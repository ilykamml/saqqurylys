import { getAdminOverview } from "@saq/db";
import { Badge, Metadata, Panel } from "@saq/ui";
import { requireStaff } from "../../lib/auth";
import { AdminNotice } from "../../components/admin-fields";
import { date, dictionary, href, label, language, type SearchValues } from "../../lib/i18n";

export default async function AdminPage({ searchParams }: { searchParams: Promise<SearchValues> }) {
  const staff = await requireStaff(); const query = await searchParams; const lang = language(query.lang); const t = dictionary(lang);
  const overview = await getAdminOverview();
  const links = [{ label: t.regions, value: overview.regions.length, path: "/admin/regions", admin: true }, { label: t.sources, value: overview.sources.length, path: "/admin/sources", admin: true }, { label: t.identityQueue, value: overview.identityQueue.filter(item => item.status === "pending").length, path: "/admin/objects", admin: true }, { label: t.jobs, value: overview.jobs.length, path: "/admin/jobs", admin: false }, { label: t.signals, value: overview.signals.length, path: "/admin/signals", admin: false }];
  return <main id="main" lang={lang === "kz" ? "kk" : "ru"}><h1>{t.adminTitle}</h1><p>{t.adminIntro}</p><p>{staff.name} — <Badge>{staff.role === "admin" ? t.admin : t.analyst}</Badge></p><AdminNotice query={query} lang={lang} /><div className="summary-grid">{links.filter(link => !link.admin || staff.role === "admin").map(link => <Panel key={link.path} title={link.label}><p>{link.value}</p><a href={href(link.path, lang)}>{link.label}</a></Panel>)}</div><Panel title={t.sources}>{overview.sources.filter(source => source.enabled && source.access !== "available").map(source => <article key={source.id}><h3>{source.name}</h3><Badge>{label(source.access, lang)}</Badge><p>{source.accessReason}</p><p>{t.lastSuccess}: {date(source.lastSuccessAt, lang)}</p></article>)}</Panel><Panel title={t.jobs}>{overview.jobs.slice(0, 10).map(job => <article key={job.id}><h3>{label(job.kind === "analysis" ? "analysis_job" : job.kind, lang)} — {job.id}</h3><Metadata rows={[{ label: t.status, value: label(job.status === "completed" ? "completed_job" : job.status, lang) }, { label: t.progress, value: `${job.progress}%` }, { label: t.time, value: date(job.createdAt, lang) }]} /></article>)}<p><a href={href("/admin/jobs", lang)}>{t.jobs}</a></p></Panel></main>;
}
