import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { getProject, readProjectNeighborhood } from "@saq/db";
import { Badge, EvidenceList, Metadata, Timeline } from "@saq/ui";
import { ProjectDetails, Deadlines } from "../../../components/project-details";
import { ProjectNeighborhood } from "../../../components/project-neighborhood";
import { ProjectTimeline } from "../../../components/project-timeline";
import { StoredReport } from "../../../components/stored-report";
import { ImageGallery } from "../../../components/image-gallery";
import { CompareToggle } from "../../../components/comparison-selection";
import { BackLink, Score, SourceList } from "../../../components/document-ui";
import { ProjectContentTabs } from "../../../components/project-content-tabs";
import { date, dictionary, href, label, language, one, type SearchValues } from "../../../lib/i18n";
import { evidenceViews, externalUrl, loadMaterials, mapGeometryView, projectTimelineSources, reportView, timelineViews } from "../../../lib/present";
import { catalogueLocation } from "../../../lib/catalogue-location";
import { projectGallery } from "../../../lib/gallery";
import { currentStaff } from "../../../lib/auth";
import type { Metadata as PageMetadata } from "next";
import { headers } from "next/headers";
import { getConfig } from "@saq/config";
import { isAdminHost, webOrigins } from "../../../lib/host-policy";

export async function generateMetadata({ params }: { params: Promise<{ id: string }> }): Promise<PageMetadata> {
  const unavailable: PageMetadata = { title: "Карточка недоступна", robots: { index: false, follow: false } };
  if (isAdminHost(await headers())) return unavailable;
  const { id } = await params;
  const project = await getProject(id);
  if (!project || project.identityStatus !== "confirmed" || project.redirectedTo) return unavailable;
  const demo = getConfig().demoMode && project.synthetic === true && project.dataset === "demo";
  if (project.synthetic && !demo) return unavailable;
  const title = demo ? `${project.name} — вымышленный ЖК Оскемена` : `${project.name} — ${project.city}`;
  const description = demo
    ? `${project.name} — вымышленный ЖК в Оскемене. Застройщик: ${project.companyName}. Условные координаты и изображения ИИ, не сведения о реальном строительстве.`
    : `${project.name}. ${project.address || project.city}. Сведения о застройщике и доступных материалах объекта.`;
  const canonical = new URL(`/projects/${encodeURIComponent(project.id)}`, webOrigins().public).href;
  return {
    title, description, alternates: { canonical },
    openGraph: { type: "website", siteName: "SAQ QURYLYS", locale: "ru_RU", title: `${title} — SAQ QURYLYS`, description, url: canonical },
  };
}

export default async function ProjectPage({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<SearchValues> }) {
  const [{ id }, query] = await Promise.all([params, searchParams]);
  const lang = language(query.lang); const t = dictionary(lang);
  const project = await getProject(id);
  if (!project) notFound();
  if (project.identityStatus !== "confirmed" && !(await currentStaff())) notFound();
  if (project.redirectedTo) redirect(href(`/projects/${encodeURIComponent(project.redirectedTo)}`, lang, { from: one(query.from), tab: one(query.tab), part: one(query.part) }));
  const [materials, gallery, neighborhood] = await Promise.all([loadMaterials(project.materialIds, project.report.report?.id), projectGallery(project), readProjectNeighborhood(project.id)]);
  const partId = one(query.part);
  const selectedPart = project.parts.find(part => part.id === partId);
  if (partId && !selectedPart) notFound();
  const displayStage = selectedPart?.stage ?? project.stage;
  const from = one(query.from);
  const catalogueHref = catalogueLocation(from) ?? href("/", lang, project.cityId ? { regionId: project.cityId } : {});
  const path = `/projects/${encodeURIComponent(project.id)}`;
  const projectHref = href(path, lang, { ...(from ? { from: catalogueHref } : {}), ...(partId ? { part: partId } : {}) });
  const evidence = evidenceViews(materials, lang, undefined, projectHref);
  const report = project.report.report;
  const reportHref = report ? href(`/reports/${encodeURIComponent(report.id)}`, lang, { from: projectHref }) : "#report";
  const geometries = [...project.geometries, ...project.parts.flatMap(part => part.geometries)].filter((item, index, all) => all.findIndex(other => other.id === item.id) === index).map(mapGeometryView);
  const materialIds = new Set(selectedPart?.bases.flatMap(basis => basis.materialId ? [basis.materialId] : []) ?? []);
  const currentMaterials = materials.filter(material => !material.metadata?.supersededByMaterialId);
  const scopedMaterials = selectedPart ? currentMaterials.filter(material => materialIds.has(material.id) || material.links.some(link => link.subject.id === project.id && (!link.partIds.length || link.partIds.includes(selectedPart.id)))) : currentMaterials;
  const historyHref = href(path, lang, { tab: "history", ...(from ? { from: catalogueHref } : {}), ...(partId ? { part: partId } : {}) });
  const projectFindingIds = new Set(report?.body.findings.filter(finding => (finding.projectId ?? (finding.subject.type === "project" ? finding.subject.id : null)) === project.id).map(finding => finding.id));
  const timelineEvidence = [...(report ? (await reportView(report, materials, lang, partId || undefined, projectHref)).findings.filter(finding => projectFindingIds.has(finding.id)).flatMap(finding => finding.evidence) : []), ...evidence];
  const events = timelineViews(project.timeline, lang, materials, projectHref).map((event, index) => {
    const stored = project.timeline[index]!;
    return { ...event, year: (stored.eventDate.value ?? stored.publishedAt)?.slice(0, 4) ?? (lang === "kz" ? "Күні белгісіз" : "Дата не установлена"),
      kind: stored.kind, partIds: stored.partIds, scope: stored.partIds.map(id => project.parts.find(part => part.id === id)?.name ?? t.notEstablished).join(", "),
      links: projectTimelineSources(stored, materials, timelineEvidence, lang, `${historyHref}#event-${encodeURIComponent(stored.id)}`) };
  });
  const scopedEvents = selectedPart ? events.filter(event => !event.partIds.length || event.partIds.includes(selectedPart.id)) : events;
  const parts = project.parts.length ? [
    { href: href(path, lang, from ? { from: catalogueHref } : {}), label: lang === "kz" ? "Барлық блоктар" : "Все блоки", current: !partId },
    ...project.parts.map(part => ({ href: href(path, lang, { part: part.id, ...(from ? { from: catalogueHref } : {}) }), label: part.name, current: partId === part.id })),
  ] : [];
  return <main id="main" className="project-page" lang={lang === "kz" ? "kk" : "ru"}>
    <BackLink to={catalogueHref}>{t.catalogue}</BackLink>
    <div className="page-heading"><div><h1>{project.name}</h1><div className="page-meta"><span>{project.address || project.city}</span>{project.companyId ? <Link href={href(`/companies/${encodeURIComponent(project.companyId)}`, lang, { from: projectHref })}>{project.companyName} →</Link> : project.companyName && <span>{project.companyName}</span>}{project.synthetic && <Badge tone="demo">{t.synthetic}</Badge>}</div></div>{project.identityStatus === "confirmed" && <CompareToggle id={project.id} name={project.name} lang={lang} />}</div>
    <div className="project-hero"><ImageGallery projectId={project.id} name={project.name} initial={gallery} lang={lang} /><aside className="project-summary-card">
      {displayStage !== "unknown" && displayStage !== "commissioned" && <Badge>{label(displayStage, lang)}</Badge>}
      <Badge>{displayStage === "commissioned" ? (lang === "kz" ? "Пайдалануға берілген" : "Сдан") : (lang === "kz" ? "Пайдалануға берілмеген" : "Не сдан")}</Badge>
      <Score value={project.risk?.score ?? project.score} zone={project.risk?.zone ?? project.zone} unknownCount={project.risk?.unknownCount ?? project.unknownCount} lang={lang} />
      <p>{report ? <>{date(report.publishedAt, lang)}, {t.version.toLocaleLowerCase("ru")} {report.version}</> : label(project.report.status, lang)}</p>
      {report && <Link className="button" href={reportHref}>{t.openReport}</Link>}
    </aside></div>
    <ProjectContentTabs initialTab={one(query.tab)} parts={parts} scopeLabel={t.scope} lang={lang} projectHref={projectHref} tabs={[
      { id: "overview", label: lang === "kz" ? "Шолу" : "Обзор", content: <>
        <div className="project-content-grid"><div><StoredReport state={project.report} materials={materials} partId={partId || undefined} lang={lang} from={projectHref} title={lang === "kz" ? "Жоба туралы не белгілі" : "Что известно о проекте"} /></div>
          <aside className="project-facts"><Metadata rows={[{ label: t.stage, value: label(selectedPart?.stage ?? project.stage, lang) }, ...(project.parts.length ? [{ label: t.blocks, value: selectedPart?.name ?? project.parts.map(part => part.name).join(", ") }] : []), { label: t.company, value: project.companyId ? <Link href={href(`/companies/${encodeURIComponent(project.companyId)}`, lang, { from: projectHref })}>{project.companyName}</Link> : project.companyName || t.notEstablished }, { label: t.availability, value: label(project.dataAvailability, lang) }]} />{project.description && <p className="muted">{project.description}</p>}{project.formerNames.length > 0 && <p className="muted">{t.aliases}: {project.formerNames.join(", ")}</p>}{project.risk && <details className="map-geometry-details"><summary>{t.factors}</summary>{project.risk.factors.map(factor => <article key={factor.code} className="finding"><p className="eyebrow">{factor.code} — {label(factor.state, lang)}</p><p>{factor.explanation}</p><EvidenceList items={evidence.filter(item => factor.evidenceIds.includes(item.id))} title={t.evidence} /></article>)}<small>{t.version}: {project.risk.rulesVersion}</small></details>}</aside>
        </div>
        <section className="panel" data-reveal><h2>{lang === "kz" ? "Соңғы өзгерістер" : "Последние изменения"}</h2><Timeline items={scopedEvents.slice(0, 3)} labels={t} /><Link href={historyHref} scroll={false}>{lang === "kz" ? "Жобаның толық тарихы" : "Вся история проекта"} →</Link></section>
      </> },
      { id: "documents", label: lang === "kz" ? "Материалдар" : "Материалы", content: <>
        <section id="documents" className="panel" data-reveal><h2>{lang === "kz" ? "Құжаттар және басқа материалдар" : "Документы и другие материалы"}</h2><SourceList materials={scopedMaterials.filter(material => material.sourceId !== "neighborhood-data")} lang={lang} from={`${projectHref}&tab=documents#documents`} /></section>
        {project.sourceUrls.length > 0 && <details id="sources" className="panel"><summary>{t.sources}</summary><ul>{project.sourceUrls.map(url => <li key={url}>{externalUrl(url) ? <a href={externalUrl(url)!} rel="noreferrer">{url}</a> : <span>{url}</span>}</li>)}</ul></details>}
      </> },
      { id: "construction", label: lang === "kz" ? "Құрылыс барысы" : "Ход строительства", content: <section id="construction" className="panel" data-reveal><h2>{lang === "kz" ? "Мерзімдер" : "Сроки"}</h2><Deadlines items={selectedPart?.deadlines ?? project.deadlines} evidence={evidence} lang={lang} prefix="project-deadline" /></section> },
      { id: "history", label: t.timeline, content: <section id="history"><h2>{lang === "kz" ? "Жоба тарихы" : "История проекта"}</h2><ProjectTimeline items={scopedEvents} parts={selectedPart ? [selectedPart] : project.parts} lang={lang} reportHref={report ? href(`/reports/${encodeURIComponent(report.id)}`, lang, { from: historyHref }) : undefined} /></section> },
      { id: "company", label: t.company, content: <section id="participants"><h2>{project.companyName || t.company}</h2>{project.companyId && <p><Link href={href(`/companies/${encodeURIComponent(project.companyId)}`, lang, { from: projectHref })}>{lang === "kz" ? "Компания профилі" : "Профиль компании"} →</Link></p>}<ProjectDetails project={selectedPart ? { ...project, parts: [selectedPart] } : project} evidence={evidence} lang={lang} /></section> },
      { id: "neighborhood", label: lang === "kz" ? "Аудан" : "Район", content: <ProjectNeighborhood items={[{ id: project.id, name: project.name, point: project.point, image: gallery.items.find(item => item.imageUrl)?.imageUrl, score: project.score, zone: project.zone, unknownCount: project.unknownCount, geometries }]} data={neighborhood} lang={lang} styleUrl={externalUrl(process.env.MAP_STYLE_URL) ?? undefined} /> },
    ]} />
  </main>;
}
