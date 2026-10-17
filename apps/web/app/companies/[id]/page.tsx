import Link from "next/link";
import { notFound } from "next/navigation";
import { getCompany } from "@saq/db";
import { Badge, EvidenceList, Metadata, Panel, Timeline } from "@saq/ui";
import { StoredReport } from "../../../components/stored-report";
import { BackLink, DetailNavigation, ProjectCover, SourceList } from "../../../components/document-ui";
import { evidenceViews, loadMaterials, timelineViews } from "../../../lib/present";
import { projectGallery } from "../../../lib/gallery";
import { date, dictionary, href, label, language, one, type SearchValues } from "../../../lib/i18n";
import { catalogueOrigin, documentReturnLocation } from "../../../lib/catalogue-location";
import { currentStaff } from "../../../lib/auth";

export default async function CompanyPage({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<SearchValues> }) {
  const [{ id }, query] = await Promise.all([params, searchParams]);
  const lang = language(query.lang); const t = dictionary(lang);
  const company = await getCompany(id); if (!company) notFound();
  const staff = await currentStaff();
  const [materials, galleries] = await Promise.all([loadMaterials(company.materialIds, company.report.report?.id), Promise.all(company.projects.map(project => projectGallery(project, { pageSize: 1, publicOnly: true })))]);
  const path = `/companies/${encodeURIComponent(company.id)}`;
  const from = documentReturnLocation(one(query.from), path);
  const catalogueFrom = catalogueOrigin(from ?? "");
  const companyHref = href(path, lang, { from: from ?? undefined });
  const evidence = evidenceViews(materials, lang, undefined, companyHref);
  const current = company.projects.filter(project => !["commissioned", "cancelled"].includes(project.stage));
  const history = company.projects.filter(project => ["commissioned", "cancelled"].includes(project.stage));
  const metric = company.metrics.find(item => item.value !== null && item.denominator > 0);
  return <main id="main" className="developer-page" lang={lang === "kz" ? "kk" : "ru"}>
    <BackLink to={catalogueFrom ?? href("/", lang)}>{t.catalogue}</BackLink>
    <div className="page-heading"><div><h1>{company.name}</h1><div className="page-meta"><span>{company.legalEntities[0]?.name}</span><span>{[...new Set(company.projects.map(project => project.city))].join(", ")}</span>{company.synthetic && <Badge tone="demo">{t.synthetic}</Badge>}</div>{company.report.report && <p className="eyebrow" style={{ marginTop: 12 }}>{t.report}: {date(company.report.report.publishedAt, lang)}</p>}</div></div>
    {staff && <div className="actions"><Link className="button" href={href("/work/materials", lang, { subject: company.id, subjectType: "company" })}>{t.addMaterial}</Link></div>}
    <div className="developer-stats" style={!metric ? { gridTemplateColumns: "repeat(3, 1fr)" } : undefined}><div><span className="stat-number">{company.projects.length}</span><span className="stat-label">{lang === "kz" ? "жоба табылды" : "найдено проектов"}</span></div><div><span className="stat-number">{company.projects.filter(project => project.stage === "construction").length}</span><span className="stat-label">{lang === "kz" ? "салынып жатыр" : "строятся"}</span></div><div><span className="stat-number">{company.projects.filter(project => project.stage === "commissioned").length}</span><span className="stat-label">{lang === "kz" ? "пайдалануға берілді" : "введены"}</span></div>{metric && <aside className="developer-metric"><p>{metric.label}</p><strong>{metric.value} {metric.unit}</strong><p><small>{metric.period}</small></p><a href={`#metric-${metric.key}`}>{lang === "kz" ? "Есептеу негізі" : "Основания расчёта"} →</a></aside>}</div>
    <DetailNavigation links={[{ href: "#overview", label: lang === "kz" ? "Шолу" : "Обзор", current: true }, { href: "#projects", label: lang === "kz" ? "Жобалар" : "Проекты" }, { href: "#history", label: t.timeline }, { href: "#entities", label: t.legalEntities }, { href: "#sources", label: t.sources }]} />
    <div className="developer-content"><div><section id="projects" className="panel"><h2>{lang === "kz" ? "Компания жобалары" : "Проекты компании"}</h2>{[{ title: t.currentProjects, projects: current }, { title: t.previousProjects, projects: history }].filter(group => group.projects.length).map(group => <section key={group.title}><p className="eyebrow">{group.title}</p>{group.projects.map(project => {
      const image = galleries[company.projects.findIndex(item => item.id === project.id)]?.items.find(item => item.imageUrl)?.imageUrl;
      const projectHref = href(`/projects/${encodeURIComponent(project.id)}`, lang, { from: catalogueFrom ?? undefined });
      return <article className="company-project-row" key={project.id} data-reveal><Link href={projectHref} prefetch={true}><ProjectCover id={project.id} name={project.name} src={image} /></Link><div><h3><Link href={projectHref}>{project.name}</Link></h3><p>{project.city}, {label(project.stage, lang).toLocaleLowerCase("ru")}</p><p>{project.address}</p>{project.reportAt && <p>{t.report}: {date(project.reportAt, lang)}</p>}<Link href={projectHref}>{t.openProject} →</Link></div></article>;
    })}</section>)}{!company.projects.length && <p className="muted">{t.noEntries}</p>}</section></div>
      <aside id="entities"><Panel title={lang === "kz" ? "Қатысушылар" : "Участники"}>{company.legalEntities.length ? company.legalEntities.map(entity => <article key={entity.id}><h3>{entity.name}</h3><p className="muted">{t.bin} {entity.bin}</p>{entity.formerNames.length > 0 && <p>{t.aliases}: {entity.formerNames.join(", ")}</p>}{company.relations.filter(relation => relation.legalEntityId === entity.id).map((relation, index) => <details className="map-geometry-details" key={index}><summary>{label(relation.role, lang)}</summary><p>{relation.basis}</p><Metadata rows={[{ label: t.period, value: `${relation.validFrom ?? t.notEstablished} — ${relation.validTo ?? t.notEstablished}` }, { label: t.state, value: label(relation.confirmed ? "confirmed" : "unverified", lang) }]} /><EvidenceList items={evidence.filter(item => relation.evidenceIds.includes(item.id))} title={t.evidence} /></details>)}</article>) : <p className="muted">{t.notEstablished}</p>}</Panel></aside>
    </div>
    <section id="overview" className="panel">{company.description && <p>{company.description}</p>}{company.formerNames.length > 0 && <p>{t.aliases}: {company.formerNames.join(", ")}</p>}<StoredReport state={company.report} materials={materials} lang={lang} from={companyHref} /></section>
    {!!company.metrics.length && <section id="metrics" className="panel"><h2>{t.statistics}</h2>{company.metrics.map(item => <article className="finding" id={`metric-${item.key}`} key={item.key}><h3>{item.label}: {item.value === null ? t.notEstablished : `${item.value} ${item.unit}`}</h3><Metadata rows={[{ label: t.formula, value: item.formula }, { label: t.denominator, value: `${item.numerator} ${lang === "kz" ? "ішінен" : "из"} ${item.denominator}` }, { label: t.period, value: item.period }, { label: t.dataCoverage, value: item.coverage }]} /><ul>{item.projectIds.map(projectId => <li key={projectId}><Link href={href(`/projects/${encodeURIComponent(projectId)}`, lang, { from: catalogueFrom ?? undefined })}>{company.projects.find(project => project.id === projectId)?.name ?? projectId}</Link></li>)}</ul></article>)}</section>}
    <section id="history" className="panel" data-reveal><h2>{lang === "kz" ? "Компания тарихы" : "История компании"}</h2><Timeline items={timelineViews(company.timeline, lang, materials, companyHref).map((event, index) => ({ ...event, links: event.links.map((link, materialIndex) => ({ ...link, label: materials.find(material => material.id === company.timeline[index]!.materialIds[materialIndex])?.title ?? link.label })) }))} labels={t} /></section>
    <section id="sources" className="panel" data-reveal><h2>{lang === "kz" ? "Профиль дереккөздері" : "Источники профиля"}</h2><SourceList materials={materials} lang={lang} from={`${companyHref}#sources`} /></section>
  </main>;
}
