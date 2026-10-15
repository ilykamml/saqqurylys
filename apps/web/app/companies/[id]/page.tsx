import { notFound } from "next/navigation";
import { getCompany } from "@saq/db";
import { Badge, CatalogueCard, EvidenceList, Metadata, Panel, Timeline } from "@saq/ui";
import { StoredReport } from "../../../components/stored-report";
import { catalogueView, evidenceViews, loadMaterials, timelineViews } from "../../../lib/present";
import { dictionary, href, label, language, type SearchValues } from "../../../lib/i18n";

export default async function CompanyPage({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<SearchValues> }) {
  const [{ id }, query] = await Promise.all([params, searchParams]);
  const lang = language(query.lang); const t = dictionary(lang);
  const company = await getCompany(id); if (!company) notFound();
  const materials = await loadMaterials(company.materialIds, company.report.report?.id);
  const evidence = evidenceViews(materials, lang);
  const current = company.projects.filter(project => !["commissioned", "cancelled"].includes(project.stage));
  const history = company.projects.filter(project => ["commissioned", "cancelled"].includes(project.stage));
  return <main id="main" lang={lang === "kz" ? "kk" : "ru"}><p><a href={href("/", lang)}>{t.catalogue}</a></p><h1>{company.name}</h1>{company.synthetic && <Badge tone="demo">{t.synthetic}</Badge>}<p>{company.description}</p>{company.formerNames.length > 0 && <p>{t.aliases}: {company.formerNames.join(", ")}</p>}
    <StoredReport state={company.report} materials={materials} lang={lang} />
    <Panel title={t.legalEntities}>{company.legalEntities.map(entity => <article key={entity.id}><h3>{entity.name}</h3><p>{t.bin}: <strong>{entity.bin}</strong></p>{entity.formerNames.length > 0 && <p>{t.aliases}: {entity.formerNames.join(", ")}</p>}{company.relations.filter(relation => relation.legalEntityId === entity.id).map((relation, index) => <div key={index}><Metadata rows={[{ label: t.role, value: label(relation.role, lang) }, { label: t.period, value: `${relation.validFrom ?? t.notEstablished} — ${relation.validTo ?? t.notEstablished}` }, { label: t.attribution, value: relation.basis }, { label: t.state, value: label(relation.confirmed ? "confirmed" : "unverified", lang) }]} /><EvidenceList items={evidence.filter(item => relation.evidenceIds.includes(item.id))} title={t.evidence} /></div>)}</article>)}</Panel>
    <Panel title={t.statistics}>{company.metrics.length ? company.metrics.map(metric => <article className="finding" id={`metric-${metric.key}`} key={metric.key}><h3>{metric.label}: {metric.value === null ? t.notEstablished : `${metric.value} ${metric.unit}`}</h3><Metadata rows={[{ label: t.formula, value: metric.formula }, { label: t.denominator, value: `${metric.numerator} ${lang === "kz" ? "ішінен" : "из"} ${metric.denominator}` }, { label: t.period, value: metric.period }, { label: t.dataCoverage, value: metric.coverage }]} /><ul>{metric.projectIds.map(projectId => <li key={projectId}><a href={href(`/projects/${encodeURIComponent(projectId)}`, lang)}>{company.projects.find(project => project.id === projectId)?.name ?? projectId}</a></li>)}</ul></article>) : <p>{t.notEstablished}</p>}</Panel>
    <h2>{t.currentProjects}</h2><div className="catalogue-grid">{current.map(project => <CatalogueCard key={project.id} item={catalogueView(project, lang)} labels={t} />)}</div>{current.length === 0 && <p>{t.noEntries}</p>}
    <h2>{t.previousProjects}</h2><div className="catalogue-grid">{history.map(project => <CatalogueCard key={project.id} item={catalogueView(project, lang)} labels={t} />)}</div>{history.length === 0 && <p>{t.noEntries}</p>}
    <Panel title={t.timeline}><p>{t.fullArchive}</p><Timeline items={timelineViews(company.timeline, lang)} labels={t} /></Panel>
    <Panel title={t.materials}><ul>{materials.map(material => <li key={material.id}><a href={href(`/materials/${encodeURIComponent(material.id)}`, lang)}>{material.title}</a> — {label(material.kind, lang)}</li>)}</ul>{materials.length === 0 && <p>{t.noEntries}</p>}</Panel>
  </main>;
}
