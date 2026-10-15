import { notFound, redirect } from "next/navigation";
import { getProject } from "@saq/db";
import { Badge, EvidenceList, Metadata, Panel, Timeline } from "@saq/ui";
import { ProjectDetails } from "../../../components/project-details";
import { ProjectMap } from "../../../components/project-map";
import { StoredReport } from "../../../components/stored-report";
import { dictionary, href, label, language, type SearchValues } from "../../../lib/i18n";
import { evidenceViews, externalUrl, loadMaterials, mapGeometryView, timelineViews } from "../../../lib/present";
import { currentStaff } from "../../../lib/auth";

export default async function ProjectPage({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<SearchValues> }) {
  const [{ id }, query] = await Promise.all([params, searchParams]);
  const lang = language(query.lang); const t = dictionary(lang);
  const project = await getProject(id);
  if (!project) notFound();
  if (project.identityStatus !== "confirmed" && !(await currentStaff())) notFound();
  if (project.redirectedTo) redirect(href(`/projects/${encodeURIComponent(project.redirectedTo)}`, lang));
  const materials = await loadMaterials(project.materialIds, project.report.report?.id);
  const evidence = evidenceViews(materials, lang);
  const geometries = [...project.geometries, ...project.parts.flatMap(part => part.geometries)].filter((item, index, all) => all.findIndex(other => other.id === item.id) === index).map(mapGeometryView);
  return <main id="main" lang={lang === "kz" ? "kk" : "ru"}><p><a href={href("/", lang)}>{t.catalogue}</a></p><h1>{project.name}</h1>{project.synthetic && <Badge tone="demo">{t.synthetic}</Badge>}<p>{project.description}</p><Metadata rows={[{ label: t.address, value: project.address }, { label: t.stage, value: label(project.stage, lang) }, { label: t.company, value: project.companyId ? <a href={href(`/companies/${encodeURIComponent(project.companyId)}`, lang)}>{project.companyName}</a> : project.companyName }, { label: t.aliases, value: project.formerNames.join(", ") || t.noEntries }, { label: t.state, value: label(project.identityStatus, lang) }]} /><div className="actions"><a className="button" href="#report">{t.openReport}</a>{project.identityStatus === "confirmed" && <a className="button secondary" href={href("/compare", lang, { ids: project.id })}>{t.compare}</a>}</div>
    <StoredReport state={project.report} materials={materials} lang={lang} />
    <Panel title={t.score}>{project.risk ? <><Badge tone={project.risk.zone}>{project.risk.score} — {label(project.risk.zone, lang)}</Badge><p>{t.factorHint}</p><p>{t.unknowns}: {project.risk.unknownCount}</p><details><summary>{t.factors}</summary>{project.risk.factors.map(factor => <article key={factor.code}><h3>{factor.code} — {factor.weight}</h3><Badge>{label(factor.state, lang)}</Badge><p>{factor.explanation}</p><EvidenceList items={evidence.filter(item => factor.evidenceIds.includes(item.id))} title={t.evidence} /></article>)}<p>{t.version}: {project.risk.rulesVersion}</p></details></> : <p>{t.notEstablished}</p>}</Panel>
    <ProjectDetails project={project} evidence={evidence} lang={lang} />
    <Panel title={t.materials}>{materials.length ? <ul>{materials.map(material => <li key={material.id}><a href={href(`/materials/${encodeURIComponent(material.id)}`, lang)}>{material.title}</a> — {label(material.kind, lang)}</li>)}</ul> : <p>{t.noEntries}</p>}</Panel>
    <Panel title={t.timeline}><p>{t.fullArchive}</p><Timeline items={timelineViews(project.timeline, lang)} labels={t} /></Panel>
    <Panel title={t.map}>{geometries.length ? <ProjectMap items={[{ id: project.id, name: project.name, geometries }]} lang={lang} styleUrl={process.env.DEMO_MODE === "true" ? undefined : externalUrl(process.env.MAP_STYLE_URL) ?? undefined} /> : <p>{t.noCoordinates}</p>}</Panel>
    {project.sourceUrls.length > 0 && <Panel title={t.sources}><ul>{project.sourceUrls.map(url => <li key={url}>{externalUrl(url) ? <a href={externalUrl(url)!} rel="noreferrer">{url}</a> : <span>{url}</span>}</li>)}</ul></Panel>}
  </main>;
}
