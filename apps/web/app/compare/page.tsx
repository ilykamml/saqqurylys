import { compareProjects, DataError, getCatalog, getMaterialsForReport, getProject } from "@saq/db";
import { ComparisonTable, EmptyState, Field, Panel, type ComparisonRow } from "@saq/ui";
import type { Project } from "@saq/domain";
import { date, dictionary, href, label, language, one, type SearchValues } from "../../lib/i18n";
import { evidenceViews, sourcedDate } from "../../lib/present";

export default async function ComparePage({ searchParams }: { searchParams: Promise<SearchValues> }) {
  const query = await searchParams; const lang = language(query.lang); const t = dictionary(lang);
  const rawIds = Array.isArray(query.ids) ? query.ids : query.ids ? [query.ids] : [];
  const ids = [...new Set(rawIds.flatMap(value => value.split(",")).filter(Boolean))];
  const valid = ids.length >= 2 && ids.length <= 4;
  const [catalogue, comparison, selected] = await Promise.all([getCatalog({ includeHistory: true, q: one(query.q), pageSize: 50 }), valid ? compareProjects(ids).catch(error => { if (error instanceof DataError && error.status === 404) return null; throw error; }) : Promise.resolve(null), !valid && ids.length <= 4 ? Promise.all(ids.map(id => getProject(id))) : Promise.resolve([])]);
  const available = [...catalogue.items, ...(comparison?.projects ?? selected.filter((item): item is Project => item !== null && item.identityStatus === "confirmed"))].filter((item, index, all) => all.findIndex(other => other.id === item.id) === index);
  const projects = comparison?.projects ?? [];
  const publishedMaterialViews = await Promise.all(projects.map(async project => {
    const report = project.report.report;
    const materials = report ? await getMaterialsForReport(report.id) : [];
    return {
      evidence: evidenceViews(materials, lang),
      terms: materials.flatMap(material => material.versions.filter(version => report?.inputVersionIds.includes(version.sourceVersionId)).flatMap(version => version.terms.map(term => ({ text: `${term.label}: ${term.value}`, href: href(`/materials/${encodeURIComponent(material.id)}`, lang, { version: version.id }), title: material.title })))),
    };
  }));
  const cell = (text: string, links?: { href: string; label: string }[]) => ({ text: text || t.notEstablished, links });
  const rows: ComparisonRow[] = [
    { label: t.company, cells: projects.map(project => cell([project.companyName, ...project.participants.map(participant => `${participant.legalEntityName}, ${t.bin}: ${participant.bin}, ${label(participant.role, lang)}`)].join("\n"), project.companyId ? [{ href: href(`/companies/${encodeURIComponent(project.companyId)}`, lang), label: project.companyName }] : [])) },
    { label: t.blocks, cells: projects.map(project => cell(project.parts.map(part => `${part.name}: ${label(part.stage, lang)}`).join("\n"))) },
    { label: t.stage, cells: projects.map(project => cell(label(project.stage, lang))) },
    { label: t.score, cells: projects.map(project => cell(`${project.risk?.score ?? t.notEstablished} — ${label(project.risk?.zone, lang)}\n${t.unknowns}: ${project.risk?.unknownCount ?? t.notEstablished}`)) },
    { label: t.basis, cells: projects.map((project, index) => cell([...project.bases.map(basis => `${basis.title}: ${label(basis.status, lang)}. ${t.scope}: ${basis.partIds.join(", ") || t.project}`), ...project.parts.flatMap(part => part.bases.map(basis => `${part.name}: ${basis.title} — ${label(basis.status, lang)}`))].join("\n"), [...project.bases, ...project.parts.flatMap(part => part.bases)].filter(basis => basis.materialId).map(basis => ({ href: publishedMaterialViews[index].evidence.find(fragment => basis.evidenceIds.includes(fragment.id))?.href ?? `${href(`/projects/${encodeURIComponent(project.id)}`, lang)}#report`, label: basis.title })))) },
    { label: t.dates, cells: projects.map(project => cell([...project.deadlines.map(deadline => `${label(`deadline:${deadline.kind}`, lang)}: ${sourcedDate(deadline.date, lang)}${deadline.supersedesId ? ` (${t.changes}: ${deadline.supersedesId})` : ""}`), ...project.parts.flatMap(part => part.deadlines.map(deadline => `${part.name}, ${label(`deadline:${deadline.kind}`, lang)}: ${sourcedDate(deadline.date, lang)}`))].join("\n"))) },
    { label: t.payments, cells: projects.map((_, index) => cell(publishedMaterialViews[index].terms.map(term => term.text).join("\n"), publishedMaterialViews[index].terms.map(term => ({ href: term.href, label: term.title })))) },
    { label: t.strengths, cells: projects.map(project => cell(project.report.report?.body.strengths.join("\n") ?? "")) },
    { label: t.concerns, cells: projects.map(project => cell(project.report.report?.body.concerns.join("\n") ?? "")) },
    { label: t.unknowns, cells: projects.map(project => cell(project.report.report?.body.unknowns.join("\n") ?? "")) },
    { label: t.changes, cells: projects.map(project => cell(project.report.report?.body.changes_since_previous.join("\n") ?? "")) },
    { label: t.freshness, cells: projects.map(project => cell(`${date(project.report.report?.publishedAt, lang)}\n${label(project.report.status, lang)}\n${t.cutoff}: ${date(project.report.report?.observationCutoffAt, lang)}`, project.report.report ? [{ href: href(`/reports/${encodeURIComponent(project.report.report.id)}`, lang), label: `${t.report} — ${t.version} ${project.report.report.version}` }] : [])) },
  ];
  const visibleRows = one(query.differences) === "true" ? rows.filter(row => new Set(row.cells.map(item => item.text)).size > 1) : rows;
  return <main id="main" lang={lang === "kz" ? "kk" : "ru"}><h1>{t.compareTitle}</h1><p>{t.compareHelp}</p><Panel title={t.selectProjects}><form method="get" action="/compare" className="filter-grid"><input type="hidden" name="lang" value={lang} />{ids.map(id => <input type="hidden" name="ids" value={id} key={id} />)}<Field label={t.search}><input name="q" defaultValue={one(query.q)} placeholder={t.searchPlaceholder} maxLength={200} /></Field><button>{t.search}</button></form><form method="get" action="/compare"><input type="hidden" name="lang" value={lang} /><div className="select-list">{available.map(project => <label className="check" key={project.id}><input name="ids" type="checkbox" value={project.id} defaultChecked={ids.includes(project.id)} />{project.name} — {project.city}</label>)}</div><p><label className="check"><input type="checkbox" name="differences" value="true" defaultChecked={one(query.differences) === "true"} />{t.onlyDifferences}</label></p><button>{t.compareAdd}</button></form></Panel>{!valid && ids.length > 0 && <p className="notice" role="alert">{t.compareInvalid}</p>}{valid && projects.length === ids.length ? <ComparisonTable headings={projects.map(project => ({ name: project.name, href: href(`/projects/${encodeURIComponent(project.id)}`, lang) }))} rows={visibleRows} labels={t} /> : valid ? <EmptyState title={t.notFound}>{t.compareInvalid}</EmptyState> : <p>{t.selectProjects}</p>}</main>;
}
