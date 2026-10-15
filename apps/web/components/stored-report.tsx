import Link from "next/link";
import type { Material, ReportState, ReportVersion } from "@saq/domain";
import { Badge, EvidenceList, Metadata, Timeline } from "@saq/ui";
import { date, dictionary, href, label, type Language } from "../lib/i18n";
import { evidenceViews, reportView, sourcedDate } from "../lib/present";
import { Bases, Deadlines } from "./project-details";
import { Icon, Score, SourceList } from "./document-ui";

export function StoredReport({ state, materials, lang, selected, partId, title }: { state: ReportState; materials: Material[]; lang: Language; selected?: ReportVersion | null; partId?: string; title?: string }) {
  const t = dictionary(lang);
  const report = selected === undefined ? state.report : selected;
  const status = selected === null ? "missing" : state.status;
  const view = report ? reportView(report, materials, lang) : null;
  const findings = view?.findings.filter(finding => !partId || report?.body.findings.find(item => item.id === finding.id)?.partIds.includes(partId) || !report?.body.findings.find(item => item.id === finding.id)?.partIds.length) ?? [];
  const groups = view && !partId ? [{ title: t.strengths, values: view.strengths }, { title: t.concerns, values: view.concerns }, { title: t.contradictions, values: view.contradictions }, { title: t.unknowns, values: [...new Set([...view.unknowns, ...view.coverage.gaps])] }, { title: t.changes, values: view.changes }] : [];
  return <section id="report" className="report-compact" lang={report?.body.language === "kk" ? "kk" : "ru"}>
    <h2>{title ?? t.report}</h2>
    {report && view ? <>
      {report.authoredFixture && <Badge tone="demo">{t.synthetic}</Badge>}
      {!partId && <p className="report-summary">{view.summary}</p>}
      {findings.map(finding => <article className="finding" id={`finding-${finding.id}`} key={finding.id} data-reveal><p className="eyebrow brand-color">{finding.kind}</p><h3>{finding.text}</h3>{finding.explanation && <p className="muted">{finding.explanation}</p>}{finding.evidence.map(item => <p key={item.id}><Link href={item.href}>{item.title} →</Link></p>)}</article>)}
      <div className="summary-grid">{groups.filter(group => group.values.length > 0).map(group => <section className="panel" key={group.title}><h2>{group.title}</h2><ul>{group.values.map((text, index) => <li key={index}>{text}</li>)}</ul></section>)}</div>
      {partId && !findings.length && <p className="muted">{lang === "kz" ? "Бұл блок бойынша қорытынды жарияланбаған" : "Выводы по этому блоку ещё не опубликованы"}</p>}
      <p><Link href={href(`/reports/${encodeURIComponent(report.id)}`, lang)}>{t.openReport} →</Link></p>
      {(lang === "kz" && report.body.language !== "kk") || (lang === "ru" && report.body.language === "kk") ? <p className="muted">{lang === "kz" ? "Есеп орыс тілінде жарияланған" : "Отчёт опубликован на казахском языке"}</p> : null}
      {status !== "ready" && <p className="notice">{label(status, lang)} — {t.report} {date(report.publishedAt, lang)}</p>}
      <details className="map-geometry-details"><summary>{lang === "kz" ? "Есеп нұсқасы" : "Версия отчёта"} {report.version}</summary><Metadata rows={[{ label: t.prepared, value: date(report.generatedAt, lang) }, { label: t.published, value: date(report.publishedAt, lang) }, { label: t.cutoff, value: date(report.observationCutoffAt, lang) }, { label: t.reportLanguage, value: report.body.language === "kk" ? "Қазақша" : "Русский" }, { label: t.scope, value: report.body.scope.partIds.join(", ") || t.all }]} />{state.history.map(version => <p key={version.id}><Link href={href(`/reports/${encodeURIComponent(version.id)}`, lang)}>{t.version} {version.version} — {date(version.publishedAt, lang)}</Link></p>)}</details>
    </> : <p className="muted">{t.noReport}</p>}
  </section>;
}

export function ReportDocument({ report, materials, lang }: { report: ReportVersion; materials: Material[]; lang: Language }) {
  const t = dictionary(lang);
  const view = reportView(report, materials, lang);
  const evidence = evidenceViews(materials, lang, report.id);
  const snapshot = report.body.projectSnapshot;
  const selectedEvidence = view.findings.flatMap(finding => finding.evidence)[0] ?? evidence[0];
  const source = selectedEvidence ? materials.find(material => material.versions.some(version => version.fragments.some(fragment => fragment.id === selectedEvidence.id))) : materials[0];
  const sourceVersion = source?.versions.find(version => report.inputVersionIds.includes(version.sourceVersionId));
  const terms = materials.flatMap(material => material.rights === "public" ? material.versions.filter(version => report.inputVersionIds.includes(version.sourceVersionId)).flatMap(version => version.terms.map(term => ({ ...term, material, version }))) : []);
  const sections = [{ id: "summary", title: t.summary }, ...(snapshot ? [{ id: "bases", title: t.basis }] : []), { id: "findings", title: t.details }, ...(terms.length ? [{ id: "terms", title: t.conditions }] : []), { id: "construction", title: t.timeline }, { id: "gaps", title: t.unknowns }, { id: "sources", title: t.sources }];
  return <div className="report-layout">
    <nav className="report-toc no-print" aria-label={lang === "kz" ? "Есеп мазмұны" : "Содержание отчёта"}><strong>{lang === "kz" ? "Есепте" : "В отчёте"}</strong>{sections.map(section => <a href={`#${section.id}`} key={section.id}>{section.title}</a>)}</nav>
    <div className="report-body" lang={report.body.language === "kk" ? "kk" : "ru"}>
      <section id="summary"><h2>{t.summary}</h2><p className="report-summary">{view.summary}</p>
        {snapshot && <div className="report-priority"><Score value={snapshot.risk?.score ?? snapshot.score} zone={snapshot.risk?.zone ?? snapshot.zone} unknownCount={snapshot.risk?.unknownCount ?? snapshot.unknownCount} lang={lang} /><div><strong>{lang === "kz" ? "Тексеру басымдығы" : "Приоритет проверки"}</strong><small>{label(snapshot.dataAvailability, lang)}</small></div></div>}
        {report.authoredFixture && <Badge tone="demo">{t.synthetic}</Badge>}{[{ title: t.strengths, values: view.strengths }, { title: t.concerns, values: view.concerns }, { title: t.contradictions, values: view.contradictions }, { title: t.changes, values: view.changes }].filter(group => group.values.length).map(group => <div key={group.title}><h3>{group.title}</h3><ul>{group.values.map((value, index) => <li key={index}>{value}</li>)}</ul></div>)}
      </section>
      {snapshot && <section id="bases"><h2>{t.basis}</h2><Bases items={snapshot.bases} evidence={evidence} lang={lang} />{snapshot.parts.map(part => <div key={part.id}><h3>{part.name}</h3><Bases items={part.bases} evidence={evidence} lang={lang} /></div>)}</section>}
      <section id="findings"><h2>{t.details}</h2>{view.findings.length ? view.findings.map(finding => <article className="report-finding" id={`finding-${finding.id}`} key={finding.id} data-reveal><p className="eyebrow brand-color">{finding.kind}</p><h3>{finding.text}</h3><p>{finding.explanation}</p><Metadata rows={[{ label: t.scope, value: finding.scope }, { label: t.eventDate, value: finding.date }]} /><EvidenceList items={finding.evidence} title={t.evidence} />{finding.laws.map((law, index) => <aside className="law" key={index}><strong>{t.applicableLaw}: </strong>{law.href ? <Link href={law.href}>{law.label}</Link> : law.label}<blockquote>{law.quote}</blockquote></aside>)}</article>) : <p className="muted">{t.noEntries}</p>}</section>
      {!!terms.length && <section id="terms"><h2>{t.conditions}</h2>{terms.map((term, index) => <div className="term-row" key={index}><span>{term.label}</span><div><p>{term.value}</p>{term.evidenceIds.length ? term.evidenceIds.map(id => evidence.find(item => item.id === id)).filter(item => !!item).map(item => <p key={item.id}><Link href={item.href}>{item.title} — {item.locator} →</Link></p>) : <Link href={href(`/materials/${encodeURIComponent(term.material.id)}`, lang, { version: term.version.id })}>{term.material.title} →</Link>}</div></div>)}</section>}
      <section id="construction"><h2>{lang === "kz" ? "Мерзімдер мен тарих" : "Сроки и история"}</h2>{snapshot && <><Deadlines items={snapshot.deadlines} evidence={evidence} lang={lang} prefix="report-deadline" />{snapshot.parts.filter(part => part.deadlines.length).map(part => <div key={part.id}><h3>{part.name}</h3><Deadlines items={part.deadlines} evidence={evidence} lang={lang} prefix={`report-part-${part.id}`} /></div>)}</>}<Timeline items={view.timeline} labels={t} idPrefix="report-event" /></section>
      <section id="gaps"><h2>{lang === "kz" ? "Жетіспейтін материалдар" : "Недостающие материалы"}</h2>{[...new Set([...view.unknowns, ...view.coverage.gaps])].length ? <ul>{[...new Set([...view.unknowns, ...view.coverage.gaps])].map((gap, index) => <li className="muted" key={index}>{gap}</li>)}</ul> : <p className="muted">{t.noEntries}</p>}</section>
      <section id="sources"><h2>{lang === "kz" ? "Есеп дереккөздері" : "Источники отчёта"}</h2><SourceList materials={materials} lang={lang} versions={report.inputVersionIds} /><details className="map-geometry-details"><summary>{t.coverage}</summary><Metadata rows={[{ label: t.lastCheck, value: view.coverage.checkedAt }, { label: t.eventDate, value: view.coverage.earliest }]} /><ul>{view.coverage.sources.map(item => <li key={item}>{item}</li>)}</ul></details></section>
    </div>
    <aside className="report-aside">{source && <><div className="source-preview"><p className="eyebrow brand-color">{selectedEvidence?.locator ?? label(source.kind, lang)}</p><h3>{source.title}</h3>{selectedEvidence && <div className="document-excerpt"><blockquote>{selectedEvidence.quote}</blockquote></div>}<Link className="button" href={selectedEvidence?.href ?? href(`/materials/${encodeURIComponent(source.id)}`, lang)}><Icon name="document" size={16} />{lang === "kz" ? "Дереккөзді ашу" : "Открыть источник"}</Link></div>{sourceVersion && <><h2 style={{ marginTop: 28, fontSize: 28 }}>{lang === "kz" ? "Дереккөз деректемелері" : "Реквизиты источника"}</h2><Metadata rows={[{ label: t.issuedDate, value: sourcedDate(sourceVersion.sourceCreatedAt, lang) }, { label: t.publicationDate, value: sourcedDate(sourceVersion.publishedAt, lang) }, { label: t.fetchedDate, value: date(sourceVersion.fetchedAt, lang) }]} /></>}</>}</aside>
  </div>;
}
