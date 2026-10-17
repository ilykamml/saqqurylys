import Link from "next/link";
import { Fragment } from "react";
import { compareProjects, DataError, getCatalog, getMaterialsForReport, getProject } from "@saq/db";
import { EmptyState, Field } from "@saq/ui";
import type { ComparisonRow } from "@saq/ui";
import type { Project } from "@saq/domain";
import { BackLink, ProjectCover } from "../../components/document-ui";
import { ComparisonSync, ShareComparison } from "../../components/comparison-selection";
import { ComparisonPicker } from "../../components/comparison-picker";
import { projectGallery } from "../../lib/gallery";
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
  const [publishedMaterialViews, galleries] = await Promise.all([Promise.all(projects.map(async project => {
    const report = project.report.report;
    const materials = report ? await getMaterialsForReport(report.id) : [];
    return {
      evidence: evidenceViews(materials, lang, report?.id),
      terms: materials.filter(material => material.rights === "public").flatMap(material => material.versions.filter(version => report?.inputVersionIds.includes(version.sourceVersionId)).flatMap(version => version.terms.map(term => ({ text: `${term.label}: ${term.value}`, href: href(`/materials/${encodeURIComponent(material.id)}`, lang, { version: version.id, ...(report ? { report: report.id } : {}) }), title: material.title })))),
    };
  })), Promise.all(projects.map(project => projectGallery(project, { pageSize: 1, publicOnly: true })))]);
  const cell = (text: string, links?: { href: string; label: string }[]) => ({ text: text || t.notEstablished, links });
  const rows: ComparisonRow[] = [
    { label: t.company, cells: projects.map(project => cell([project.companyName, ...project.participants.map(participant => `${participant.legalEntityName}, ${t.bin}: ${participant.bin}, ${label(participant.role, lang)}`)].join("\n"), project.companyId ? [{ href: href(`/companies/${encodeURIComponent(project.companyId)}`, lang), label: project.companyName }] : [])) },
    { label: t.blocks, cells: projects.map(project => cell(project.parts.map(part => `${part.name}: ${label(part.stage, lang)}`).join("\n"))) },
    { label: t.stage, cells: projects.map(project => cell(label(project.stage, lang))) },
    { label: t.basis, cells: projects.map((project, index) => cell([...project.bases.map(basis => `${basis.title}: ${label(basis.status, lang)}\n${t.scope}: ${basis.partIds.join(", ") || t.project}`), ...project.parts.flatMap(part => part.bases.map(basis => `${part.name}: ${basis.title} — ${label(basis.status, lang)}`))].join("\n"), [...project.bases, ...project.parts.flatMap(part => part.bases)].filter(basis => basis.materialId).map(basis => ({ href: publishedMaterialViews[index]!.evidence.find(fragment => basis.evidenceIds.includes(fragment.id))?.href ?? `${href(`/projects/${encodeURIComponent(project.id)}`, lang)}#report`, label: basis.title })))) },
    { label: t.dates, cells: projects.map(project => cell([...project.deadlines.map(deadline => `${label(`deadline:${deadline.kind}`, lang)}: ${sourcedDate(deadline.date, lang)}`), ...project.parts.flatMap(part => part.deadlines.map(deadline => `${part.name}, ${label(`deadline:${deadline.kind}`, lang)}: ${sourcedDate(deadline.date, lang)}`))].join("\n"))) },
    { label: t.payments, cells: projects.map((_, index) => cell(publishedMaterialViews[index]!.terms.map(term => term.text).join("\n"), publishedMaterialViews[index]!.terms.map(term => ({ href: term.href, label: term.title })))) },
    { label: t.strengths, cells: projects.map(project => cell(project.report.report?.body.strengths.join("\n") ?? "")) },
    { label: t.concerns, cells: projects.map(project => cell(project.report.report?.body.concerns.join("\n") ?? "")) },
    { label: t.unknowns, cells: projects.map(project => cell(project.report.report?.body.unknowns.map(statement => statement.text).join("\n") ?? "")) },
    { label: t.changes, cells: projects.map(project => cell(project.report.report?.body.changes_since_previous.join("\n") ?? "")) },
    { label: t.score, cells: projects.map(project => cell(project.risk ? (project.risk.score === 0 && project.risk.unknownCount >= 6 ? (lang === "kz" ? "Мәлімет жеткіліксіз" : "Недостаточно данных") : `${project.risk.score}\n${t.unknowns}: ${project.risk.unknownCount}`) : t.notEstablished)) },
    { label: t.freshness, cells: projects.map(project => cell(`${date(project.report.report?.publishedAt, lang)}\n${label(project.report.status, lang)}\n${t.cutoff}: ${date(project.report.report?.observationCutoffAt, lang)}`, project.report.report ? [{ href: href(`/reports/${encodeURIComponent(project.report.report.id)}`, lang), label: `${t.report} — ${t.version} ${project.report.report.version}` }] : [])) },
  ];
  const differences = one(query.differences) === "true";
  const visibleRows = differences ? rows.filter(row => new Set(row.cells.map(item => item.text)).size > 1) : rows;
  const groups = [{ title: lang === "kz" ? "Жоба мен құжаттар" : "Проект и документы", labels: [t.company, t.blocks, t.stage, t.basis] }, { title: lang === "kz" ? "Мерзімдер" : "Сроки", labels: [t.dates] }, { title: lang === "kz" ? "Шарттар мен деректер" : "Условия и доступность данных", labels: [t.payments, t.strengths, t.concerns, t.unknowns, t.changes, t.score, t.freshness] }];
  const replaceId = one(query.replace);
  return <main id="main" className="comparison-page" lang={lang === "kz" ? "kk" : "ru"}>
    <BackLink to={href("/", lang)}>{t.catalogue}</BackLink>
    {!!ids.length && ids.length <= 4 && <ComparisonSync projects={available.filter(project => ids.includes(project.id)).map(project => ({ id: project.id, name: project.name }))} />}
    <div className="page-heading"><div><h1>{t.compareTitle}</h1><p className="muted">{lang === "kz" ? "Таңдалды" : "Выбрано"} {ids.length} ЖК</p></div><div className="actions"><ShareComparison lang={lang} /><a href="#comparison-picker" className="button">{lang === "kz" ? "ЖК қосу" : "Добавить ЖК"}</a></div></div>
    {valid && projects.length === ids.length ? <><nav className="comparison-controls" aria-label={t.onlyDifferences}><Link href={href("/compare", lang, { ids: ids.join(",") })} aria-current={!differences ? "page" : undefined}>{lang === "kz" ? "Барлық параметрлер" : "Все параметры"}</Link><Link href={href("/compare", lang, { ids: ids.join(","), differences: "true" })} aria-current={differences ? "page" : undefined}>{t.onlyDifferences}</Link></nav>
      <div className="table-scroll"><table className="comparison-table"><thead><tr><th scope="col">{lang === "kz" ? "Барлық блоктар" : "Все блоки"}</th>{projects.map((project, index) => <th key={project.id} scope="col"><Link href={href(`/projects/${encodeURIComponent(project.id)}`, lang)}><ProjectCover id={project.id} name={project.name} src={galleries[index]?.items.find(item => item.imageUrl)?.imageUrl} /></Link><h2><Link href={href(`/projects/${encodeURIComponent(project.id)}`, lang)}>{project.name}</Link></h2><p>{project.address}</p><div className="actions"><Link href={`${href("/compare", lang, { ids: ids.join(","), replace: project.id, ...(differences ? { differences: "true" } : {}) })}#comparison-picker`}>{lang === "kz" ? "Ауыстыру" : "Заменить"}</Link><Link href={href("/compare", lang, { ids: ids.filter(id => id !== project.id).join(","), ...(differences ? { differences: "true" } : {}) })}>{lang === "kz" ? "Алып тастау" : "Убрать"}</Link></div></th>)}</tr></thead><tbody>{groups.map(group => {
        const values = visibleRows.filter(row => group.labels.includes(row.label));
        return values.length ? <Fragment key={group.title}><tr className="comparison-section"><th colSpan={projects.length + 1}>{group.title}</th></tr>{values.map(row => <tr key={row.label}><th scope="row">{row.label}</th>{row.cells.map((value, index) => <td key={projects[index]!.id}><p className="preserve-lines">{value.text}</p>{value.links?.map((link, position) => <p key={`${link.href}-${position}`}><Link href={link.href}>{link.label} →</Link></p>)}</td>)}</tr>)}</Fragment> : null;
      })}</tbody></table></div>{differences && !visibleRows.length && <p className="muted">{lang === "kz" ? "Жарияланған деректерде айырмашылық жоқ" : "В опубликованных данных различий нет"}</p>}<p className="muted">{lang === "kz" ? "Балл тұрғын үй сапасын бағаламайды және сатып алу қауіпсіздігіне кепілдік бермейді." : "Балл не оценивает качество жилья и не гарантирует безопасность покупки."}</p>
    </> : valid ? <EmptyState title={t.notFound}>{t.compareInvalid}</EmptyState> : ids.length > 0 && <p className="notice" role="status">{t.compareInvalid}</p>}
    <section id="comparison-picker" className="comparison-picker"><h2>{replaceId ? (lang === "kz" ? "ЖК ауыстыру" : "Заменить ЖК") : t.selectProjects}</h2><form method="get" action="/compare" className="inline-controls" style={{ marginBottom: 24 }}><input type="hidden" name="lang" value={lang} />{ids.map(id => <input type="hidden" name="ids" value={id} key={id} />)}<Field label={t.search}><input name="q" defaultValue={one(query.q)} placeholder={t.searchPlaceholder} maxLength={200} /></Field><button type="submit">{t.search}</button></form><ComparisonPicker key={`${ids.join(",")}-${replaceId}-${one(query.q)}`} items={available.map(project => ({ id: project.id, name: project.name, city: project.city }))} selected={ids.filter(id => id !== replaceId)} differences={differences} lang={lang} /></section>
  </main>;
}
