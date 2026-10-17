import Link from "next/link";
import { Fragment } from "react";
import { compareProjects, DataError, getCatalog, getProject } from "@saq/db";
import { EmptyState, Field } from "@saq/ui";
import type { ComparisonRow } from "@saq/ui";
import type { Project } from "@saq/domain";
import { BackLink, ProjectCover } from "../../components/document-ui";
import { ComparisonSync, ShareComparison } from "../../components/comparison-selection";
import { ComparisonPicker } from "../../components/comparison-picker";
import { projectGallery } from "../../lib/gallery";
import { date, dictionary, href, label, language, one, type SearchValues } from "../../lib/i18n";
import { evidenceViews, loadMaterials, sourcedDate } from "../../lib/present";
import { reportRiskViews } from "../../lib/report-risk";

export default async function ComparePage({ searchParams }: { searchParams: Promise<SearchValues> }) {
  const query = await searchParams; const lang = language(query.lang); const t = dictionary(lang);
  const rawIds = Array.isArray(query.ids) ? query.ids : query.ids ? [query.ids] : [];
  const ids = [...new Set(rawIds.flatMap(value => value.split(",")).filter(Boolean))];
  const valid = ids.length >= 2 && ids.length <= 4;
  const [catalogue, comparison, selected] = await Promise.all([getCatalog({ includeHistory: true, q: one(query.q), pageSize: 50 }), valid ? compareProjects(ids).catch(error => { if (error instanceof DataError && error.status === 404) return null; throw error; }) : Promise.resolve(null), ids.length <= 4 ? Promise.all(ids.map(id => getProject(id))) : Promise.resolve([])]);
  const available = [...catalogue.items, ...selected.filter((item): item is Project => item !== null && item.identityStatus === "confirmed" && !item.redirectedTo)].filter((item, index, all) => all.findIndex(other => other.id === item.id) === index);
  const projects = comparison?.projects ?? [];
  const [views, galleries] = await Promise.all([Promise.all(projects.map(async project => {
    const report = project.report.report;
    const materials = await loadMaterials(project.materialIds, report?.id);
    const currentMaterials = materials.filter(material => project.materialIds.includes(material.id) && !material.metadata?.supersededByMaterialId
      && material.links.some(link => link.confirmed && link.subject.type === "project" && link.subject.id === project.id));
    const projectHref = href(`/projects/${encodeURIComponent(project.id)}`, lang);
    const savedRisk = report?.body.riskAssessment ?? report?.body.projectSnapshot?.risk;
    const risk = savedRisk ?? project.risk;
    const factors = reportRiskViews(savedRisk ? report : null, materials, lang, projectHref, project.risk);
    const evidence = evidenceViews(materials, lang, undefined, projectHref);
    return {
      evidence, factors, risk,
      assessment: risk ? `${lang === "kz" ? "Бағалау күні" : "Дата оценки"}: ${date(risk.calculatedAt, lang)}${savedRisk && report ? `; ${t.version} ${report.version}; ${t.cutoff}: ${date(report.observationCutoffAt, lang)}` : ""}` : t.notEstablished,
      assessmentLinks: [{ href: `${projectHref}#report`, label: lang === "kz" ? "Балл негіздемесі" : "Обоснование баллов" }, ...(savedRisk && report ? [{ href: href(`/reports/${encodeURIComponent(report.id)}`, lang), label: `${lang === "kz" ? "Сақталған бағалау" : "Сохранённая оценка"} — ${t.version} ${report.version}` }] : [])],
      terms: currentMaterials.filter(material => material.rights === "public").flatMap(material => material.versions.filter(version => version.id === material.currentVersionId).flatMap(version => version.terms.map(term => ({
        text: `${term.label}: ${term.value}\n${material.sourceName}, ${t.version} ${version.version}, ${date(version.fetchedAt, lang)}`,
        links: term.evidenceIds.flatMap(id => {
          const fragment = evidence.find(item => item.id === id && version.fragments.some(candidate => candidate.id === id));
          return fragment ? [{ href: fragment.href, label: fragment.title }] : [];
        }),
        href: href(`/materials/${encodeURIComponent(material.id)}`, lang, { version: version.id }), title: version.title || material.title,
      })))),
      observedAt: currentMaterials.flatMap(material => material.versions.filter(version => version.id === material.currentVersionId).map(version => version.fetchedAt)).sort().at(-1),
    };
  })), Promise.all(projects.map(project => projectGallery(project, { pageSize: 1, publicOnly: true })))]);
  const cell = (text: string, links?: { href: string; label: string }[]) => ({ text: text || t.notEstablished, links });
  const evidenceLinks = (index: number, evidenceIds: string[]) => [...new Set(evidenceIds)].flatMap(id => {
    const fragment = views[index]!.evidence.find(item => item.id === id);
    return fragment ? [{ href: fragment.href, label: fragment.title }] : [];
  });
  const factorCell = (index: number, state: "confirmed" | "refuted" | "unknown") => {
    const view = views[index]!;
    const factors = view.factors.filter(factor => factor.state === state);
    const text = factors.map(factor => `${factor.code}: ${factor.title} — ${factor.microReason}`).join("\n");
    return cell(text ? `${text}\n${view.assessment}` : "", factors.flatMap(factor => factor.evidence.flatMap(source => source.selections.map(selection => ({ href: selection.href, label: `${factor.code}: ${selection.title} — ${t.version} ${selection.version}` })))));
  };
  const changesLabel = lang === "kz" ? "Соңғы оқиғалар мен өзгерістер" : "Последние события и изменения";
  const refutedLabel = lang === "kz" ? "Балл беру негіздері теріске шығарылған" : "Опровергнутые основания начисления";
  const rows: ComparisonRow[] = [
    { label: t.company, cells: projects.map((project, index) => cell([project.companyName, ...project.participants.filter(participant => participant.confirmed).map(participant => `${participant.legalEntityName}, ${t.bin}: ${participant.bin || t.notEstablished}, ${label(participant.role, lang)}`)].filter(Boolean).join("\n"), [...(project.companyId ? [{ href: href(`/companies/${encodeURIComponent(project.companyId)}`, lang), label: project.companyName || t.company }] : []), ...evidenceLinks(index, project.participants.filter(participant => participant.confirmed).flatMap(participant => participant.evidenceIds))])) },
    { label: t.blocks, cells: projects.map(project => cell(project.parts.map(part => `${part.name}: ${label(part.stage, lang)}`).join("\n"))) },
    { label: t.stage, cells: projects.map(project => cell(label(project.stage, lang))) },
    { label: t.basis, cells: projects.map((project, index) => cell([...project.bases.map(basis => `${basis.title}: ${label(basis.status, lang)}\n${t.scope}: ${basis.partIds.map(id => project.parts.find(part => part.id === id)?.name ?? t.notEstablished).join(", ") || t.project}`), ...project.parts.flatMap(part => part.bases.map(basis => `${part.name}: ${basis.title} — ${label(basis.status, lang)}`))].join("\n"), [...evidenceLinks(index, [...project.bases, ...project.parts.flatMap(part => part.bases)].flatMap(basis => basis.evidenceIds)), { href: `${href(`/projects/${encodeURIComponent(project.id)}`, lang)}#object-details`, label: t.details }])) },
    { label: t.dates, cells: projects.map((project, index) => cell([...project.deadlines.map(deadline => `${label(`deadline:${deadline.kind}`, lang)}: ${sourcedDate(deadline.date, lang, true)}`), ...project.parts.flatMap(part => part.deadlines.map(deadline => `${part.name}, ${label(`deadline:${deadline.kind}`, lang)}: ${sourcedDate(deadline.date, lang, true)}`))].join("\n"), [...evidenceLinks(index, [...project.deadlines, ...project.parts.flatMap(part => part.deadlines)].flatMap(deadline => deadline.evidenceIds)), { href: `${href(`/projects/${encodeURIComponent(project.id)}`, lang, { tab: "construction" })}#construction`, label: t.details }])) },
    { label: t.payments, cells: projects.map((_, index) => cell(views[index]!.terms.map(term => term.text).join("\n"), views[index]!.terms.flatMap(term => term.links.length ? term.links : [{ href: term.href, label: term.title }]))) },
    { label: refutedLabel, cells: projects.map((_, index) => factorCell(index, "refuted")) },
    { label: t.concerns, cells: projects.map((_, index) => factorCell(index, "confirmed")) },
    { label: t.unknowns, cells: projects.map((project, index) => {
      const factors = factorCell(index, "unknown");
      return cell([!project.companyId ? (lang === "kz" ? "Компаниямен байланыс расталмаған" : "Связь с компанией не подтверждена") : "", !project.bases.length && !project.parts.some(part => part.bases.length) ? (lang === "kz" ? "Ақша тарту негіздері анықталмаған" : "Основания привлечения денег не установлены") : "", !project.deadlines.length && !project.parts.some(part => part.deadlines.length) ? (lang === "kz" ? "Мерзімдер анықталмаған" : "Сроки не установлены") : "", !views[index]!.terms.length ? (lang === "kz" ? "Төлем мен шарт талаптары анықталмаған" : "Условия оплаты и договора не установлены") : "", factors.text === t.notEstablished ? "" : factors.text].filter(Boolean).join("\n"));
    }) },
    { label: changesLabel, cells: projects.map(project => cell(project.timeline.slice().sort((a, b) => b.observedAt.localeCompare(a.observedAt)).slice(0, 3).map(event => `${sourcedDate(event.eventDate, lang)}: ${event.title}`).join("\n"), [{ href: `${href(`/projects/${encodeURIComponent(project.id)}`, lang, { tab: "history" })}#history`, label: t.timeline }])) },
    { label: t.score, cells: projects.map((_, index) => { const view = views[index]!; return cell(view.risk ? `${view.risk.unknownCount >= 6 ? (lang === "kz" ? "Мәлімет жеткіліксіз" : "Недостаточно данных") : view.risk.score}\n${t.unknowns}: ${view.risk.unknownCount}\n${view.assessment}` : "", view.assessmentLinks); }) },
    { label: t.freshness, cells: projects.map((project, index) => cell(`${lang === "kz" ? "Жоба деректері жаңартылды" : "Данные проекта обновлены"}: ${date(project.updatedAt, lang)}\n${lang === "kz" ? "Материалдардың соңғы тіркелуі" : "Последняя фиксация материалов"}: ${date(views[index]!.observedAt, lang)}\n${label(project.report.status, lang)}\n${views[index]!.assessment}`, views[index]!.assessmentLinks)) },
  ];
  const differences = one(query.differences) === "true";
  const visibleRows = differences ? rows.filter(row => new Set(row.cells.map(item => item.text)).size > 1) : rows;
  const groups = [{ title: lang === "kz" ? "Жоба мен құжаттар" : "Проект и документы", labels: [t.company, t.blocks, t.stage, t.basis] }, { title: lang === "kz" ? "Мерзімдер" : "Сроки", labels: [t.dates] }, { title: lang === "kz" ? "Шарттар мен деректер" : "Условия и доступность данных", labels: [t.payments, refutedLabel, t.concerns, t.unknowns, changesLabel, t.score, t.freshness] }];
  const requestedReplacement = one(query.replace);
  const replaceId = ids.includes(requestedReplacement ?? "") ? requestedReplacement : undefined;
  return <main id="main" className="comparison-page" lang={lang === "kz" ? "kk" : "ru"}>
    <BackLink to={href("/", lang)}>{t.catalogue}</BackLink>
    {ids.length <= 4 && <ComparisonSync projects={ids.flatMap(id => { const project = available.find(item => item.id === id); return project ? [{ id: project.id, name: project.name }] : []; })} />}
    <div className="page-heading"><div><h1>{t.compareTitle}</h1><p className="muted">{lang === "kz" ? "Таңдалды" : "Выбрано"} {ids.length} ЖК</p></div><div className="actions"><ShareComparison lang={lang} /><a href="#comparison-picker" className="button">{lang === "kz" ? "ЖК қосу" : "Добавить ЖК"}</a></div></div>
    <p className="notice">{lang === "kz" ? "Жоба деректері мен материалдардың ағымдағы нұсқалары салыстырылады. Факторлар мен балл көрсетілген күнгі бағалауға жатады; сақталған бағалау жаңа деректердің толықтығын немесе сатып алу қауіпсіздігін растамайды." : "Сравниваются текущие сведения о проектах и версии материалов. Факторы и балл относятся к оценке на указанную дату; сохранённая оценка не подтверждает полноту новых данных или безопасность покупки."}</p>
    {valid && projects.length === ids.length ? <><nav className="comparison-controls" aria-label={t.onlyDifferences}><Link href={href("/compare", lang, { ids: ids.join(",") })} aria-current={!differences ? "page" : undefined}>{lang === "kz" ? "Барлық параметрлер" : "Все параметры"}</Link><Link href={href("/compare", lang, { ids: ids.join(","), differences: "true" })} aria-current={differences ? "page" : undefined}>{t.onlyDifferences}</Link></nav>
      <div className="table-scroll"><table className="comparison-table"><thead><tr><th scope="col">{lang === "kz" ? "Барлық блоктар" : "Все блоки"}</th>{projects.map((project, index) => <th key={project.id} scope="col"><Link href={href(`/projects/${encodeURIComponent(project.id)}`, lang)}><ProjectCover id={project.id} name={project.name} src={galleries[index]?.items.find(item => item.imageUrl)?.imageUrl} /></Link><h2><Link href={href(`/projects/${encodeURIComponent(project.id)}`, lang)}>{project.name}</Link></h2><p>{project.address}</p><div className="actions"><Link href={`${href("/compare", lang, { ids: ids.join(","), replace: project.id, ...(differences ? { differences: "true" } : {}) })}#comparison-picker`}>{lang === "kz" ? "Ауыстыру" : "Заменить"}</Link><Link href={href("/compare", lang, { ids: ids.filter(id => id !== project.id).join(","), ...(differences ? { differences: "true" } : {}) })}>{lang === "kz" ? "Алып тастау" : "Убрать"}</Link></div></th>)}</tr></thead><tbody>{groups.map(group => {
        const values = visibleRows.filter(row => group.labels.includes(row.label));
        return values.length ? <Fragment key={group.title}><tr className="comparison-section"><th colSpan={projects.length + 1}>{group.title}</th></tr>{values.map(row => <tr key={row.label}><th scope="row">{row.label}</th>{row.cells.map((value, index) => <td key={projects[index]!.id}><p className="preserve-lines">{value.text}</p>{value.links?.map((link, position) => <p key={`${link.href}-${position}`}><Link href={link.href}>{link.label} →</Link></p>)}</td>)}</tr>)}</Fragment> : null;
      })}</tbody></table></div>{differences && !visibleRows.length && <p className="muted">{lang === "kz" ? "Жарияланған деректерде айырмашылық жоқ" : "В опубликованных данных различий нет"}</p>}<p className="muted">{lang === "kz" ? "Балл тұрғын үй сапасын бағаламайды және сатып алу қауіпсіздігіне кепілдік бермейді." : "Балл не оценивает качество жилья и не гарантирует безопасность покупки."}</p>
    </> : valid ? <EmptyState title={t.notFound}>{t.compareInvalid}</EmptyState> : ids.length > 0 && <p className="notice" role="status">{t.compareInvalid}</p>}
    <section id="comparison-picker" className="comparison-picker"><h2>{replaceId ? (lang === "kz" ? "ЖК ауыстыру" : "Заменить ЖК") : t.selectProjects}</h2><form method="get" action="/compare" className="inline-controls" style={{ marginBottom: 24 }}><input type="hidden" name="lang" value={lang} />{ids.map(id => <input type="hidden" name="ids" value={id} key={id} />)}{differences && <input type="hidden" name="differences" value="true" />}{replaceId && <input type="hidden" name="replace" value={replaceId} />}<Field label={t.search}><input name="q" defaultValue={one(query.q)} placeholder={t.searchPlaceholder} maxLength={200} /></Field><button type="submit">{t.search}</button></form><ComparisonPicker key={`${ids.join(",")}-${replaceId}-${one(query.q)}`} items={available.map(project => ({ id: project.id, name: project.name, city: project.city }))} selected={ids} replaceId={replaceId} differences={differences} lang={lang} /></section>
  </main>;
}
