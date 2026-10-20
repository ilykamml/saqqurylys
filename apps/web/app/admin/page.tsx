import Link from "next/link";
import { getDemoVisibility } from "@saq/db";
import { getActiveDataset } from "@saq/config";
import { getAdminOverview } from "@saq/db";
import { AdminForm, Badge, Metadata, Panel } from "@saq/ui";
import { requireStaff } from "../../lib/auth";
import { AdminNotice, ReasonField } from "../../components/admin-fields";
import { date, dictionary, href, label, language, type SearchValues } from "../../lib/i18n";

import { AdminUpdates } from "../../components/admin-updates";
export default async function AdminPage({ searchParams }: { searchParams: Promise<SearchValues> }) {
  const staff = await requireStaff(); const query = await searchParams; const lang = language(query.lang); const t = dictionary(lang);
  const overview = await getAdminOverview();
  const demoVisible = getActiveDataset() === "demo" ? await getDemoVisibility() : true;
  const links = [{ label: t.regions, value: overview.regions.length, path: "/admin/regions", admin: true }, { label: t.sources, value: overview.sources.length, path: "/admin/sources", admin: true }, { label: t.identityQueue, value: overview.identityQueue.filter(item => item.status === "pending").length, path: "/admin/objects", admin: true }, { label: lang === "kz" ? "Іске қосулар" : "Запуски", value: overview.jobs.length, path: "/admin/jobs", admin: false }];
  const unavailable = overview.sources.filter(source => source.enabled && source.access !== "available");
  return <main id="main" lang={lang === "kz" ? "kk" : "ru"}>
    <div className="page-heading"><h1>{lang === "kz" ? "Агент шолуы" : "Обзор агента"}</h1><div className="actions">{staff.role === "admin" && <Link className="button" href={href("/admin/objects", lang)}>{lang === "kz" ? "Жаңа тапсырма" : "Новое поручение"} →</Link>}<Link className="button secondary" href={href("/admin/jobs", lang)}>{lang === "kz" ? "Агент жұмысы" : "Работа агента"}</Link></div></div>
    <AdminNotice query={query} lang={lang} />
    <div className="admin-overview-links">{links.filter(link => !link.admin || staff.role === "admin").map(link => <Link key={link.path} href={href(link.path, lang)}><span>{link.label}</span><strong>{link.value}</strong></Link>)}</div>
    {staff.role === "admin" && <AdminUpdates csrf={staff.csrf} lang={lang} />}
    {staff.role === "admin" && getActiveDataset() === "demo" && <Panel title={lang === "kz" ? "Көрсетілім материалдары" : "Демонстрационные данные"}><p>{lang === "kz" ? "Бұл параметр тек ойдан шығарылған оқу жобаларын, компанияларды, материалдарды және байланысты сигналдарды жасырады. Жинау мен нақты деректерге әсер етпейді." : "Настройка скрывает только вымышленные учебные проекты, компании, материалы и связанные сигналы. Возможность сбора и реальные данные не меняются."}</p><AdminForm action="demo-visibility" csrf={staff.csrf} returnTo="/admin" lang={lang} submitLabel={lang === "kz" ? "Сақтау" : "Сохранить"}><label className="check"><input type="checkbox" name="visible" defaultChecked={demoVisible} />{lang === "kz" ? "Көрсетілім деректерін көрсету" : "Показывать демонстрационные данные"}</label><ReasonField lang={lang} /></AdminForm></Panel>}
    {!!unavailable.length && <details className="panel"><summary>{lang === "kz" ? "Дереккөздердің қолжетімділігі" : "Доступность источников"} {unavailable.length}</summary>{unavailable.map(source => <article className="finding" key={source.id}><h3>{source.name}</h3><Badge>{label(source.access, lang)}</Badge>{source.accessReason && <p>{source.accessReason}</p>}<p className="muted">{t.lastSuccess}: {date(source.lastSuccessAt, lang)}</p></article>)}</details>}
    <Panel title={lang === "kz" ? "Соңғы іске қосулар" : "Последние запуски"}>{overview.jobs.length ? overview.jobs.slice(0, 10).map(job => <article className="finding" key={job.id}><h3><Link href={href("/admin/jobs", lang, { job: job.id })}>{label(job.kind === "analysis" ? "analysis_job" : job.kind, lang)} →</Link></h3><Metadata rows={[{ label: t.status, value: label(job.status === "completed" ? "completed_job" : job.status, lang) }, { label: t.progress, value: `${job.progress}%` }, { label: t.time, value: date(job.createdAt, lang) }]} /></article>) : <p className="muted">{t.noEntries}</p>}<Link href={href("/admin/jobs", lang)}>{lang === "kz" ? "Барлық іске қосулар" : "Все запуски"} →</Link></Panel>
  </main>;
}
