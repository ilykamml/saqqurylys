import Link from "next/link";
import type { Material, Project, ReportState, ReportVersion, Signal } from "@saq/domain";
import { AdminForm, Badge, Metadata, Timeline, type FindingView } from "@saq/ui";
import { ReasonField } from "./admin-fields";
import { date, dictionary, href, label, type Language } from "../lib/i18n";
import { evidenceViews, externalUrl, preliminaryRegistryChecks, reportView, sourcedDate } from "../lib/present";
import { Bases, Deadlines } from "./project-details";
import { Icon, Score, SourceList } from "./document-ui";
import { groupReportEvidence } from "../lib/report-evidence";
import { reportSourceFactViews, type ReportSourceFactView } from "../lib/report-source-facts";
import { reportRiskViews } from "../lib/report-risk";
import { isStructuredMaterial, mapStructuredMaterialFields } from "../lib/structured-material";

export function ProjectRiskEvidence({ report, risk, materials, lang, from, signal, csrf, returnTo, projectParts }: {
  report: ReportVersion | null; risk?: Project["risk"]; materials: Material[]; lang: Language; from?: string;
  signal?: Signal; csrf?: string; returnTo?: string; projectParts?: Project["parts"];
}) {
  return <RiskBreakdown report={report} risk={risk} materials={materials} lang={lang} from={from} signal={signal} csrf={csrf} returnTo={returnTo} projectParts={projectParts} />;
}

function RiskBreakdown({ report, risk, materials, lang, from, signal, csrf, returnTo, projectParts }: {
  report: ReportVersion | null; risk?: Project["risk"]; materials: Material[]; lang: Language; from?: string;
  signal?: Signal; csrf?: string; returnTo?: string; projectParts?: Project["parts"];
}) {
  const factors = reportRiskViews(report, materials, lang, from, risk);
  const sourceNumbers = report ? reportSourceFactViews(report, materials, lang, undefined, from, ["basicData.warranty_number"]) : [];
  const registryChecks = report ? preliminaryRegistryChecks(report) : [];
  const signalVersion = signal?.versions.find(version => version.id === signal.currentVersionId);
  const decisions = signalVersion ? signal?.decisions.filter(decision => decision.signalVersionId === signalVersion.id) ?? [] : [];
  const latestDecision = decisions.at(-1);
  if (!factors.length) return null;
  return <section className="report-risk">
    <h2>{report?.subject.type === "material" ? (lang === "kz" ? "Материал бойынша баллдар" : "Баллы по материалу") : (lang === "kz" ? "Балл негіздемесі" : "Обоснование баллов")}</h2>
    <div className="report-risk-list">{factors.map(factor => <article className="report-risk-factor" data-risk-code={factor.code} data-risk-state={factor.state} key={factor.code}>
      {factor.state === "unknown" ? <>
        <div className="report-risk-row">
          <strong className="report-risk-code">{factor.code}</strong>
          <span className="report-risk-copy">{factor.title}</span>
          <span className="report-risk-status">{factor.microReason}</span>
        </div>
        {factor.code === "R1" && sourceNumbers.flatMap(source => source.sections.flatMap(section => section.rows.map(row =>
          <p className="muted" key={`${source.id}:${row.label}:${row.value}`}>
            {lang === "kz" ? "Дереккөздегі нөмір:" : "Номер в источнике:"}{" "}
            <Link href={source.href}>{row.value}</Link> — {source.title}, {source.publisher}
          </p>,
        )))}
      </> : <details>
        <summary className="report-risk-row">
          <strong className="report-risk-code">{factor.code}</strong>
          <span className="report-risk-copy"><span className="report-risk-title">{factor.title}</span><span className="report-risk-reason">{factor.microReason}</span></span>
          <strong className="report-risk-points">{factor.points !== null && factor.points > 0 ? "+" : ""}{factor.points} {lang === "kz" ? "балл" : "баллов"}</strong>
        </summary>
        <div className="report-risk-detail">
          <p>{factor.explanation}</p>
          {!!factor.evidence.length && <ul>{factor.evidence.map(source => <li key={source.materialId}>
            <Link href={source.href}>{source.title}</Link> — {source.publisher}
            {source.selections.length > 1 && <div className="muted">
              {source.selections.map((selection, index) => <span key={selection.id}>
                {index > 0 && ", "}
                <Link href={selection.href}>{lang === "kz" ? "Нұсқа" : "Версия"} {selection.version}, {lang === "kz" ? "үзінді" : "фрагмент"} {selection.fragmentNumber}</Link>
              </span>)}
            </div>}
          </li>)}</ul>}
          {!factor.evidence.length && <p className="muted">{lang === "kz" ? "Негіздеме дереккөзі ашық көрсетілім үшін қолжетімсіз" : "Источник основания недоступен для публичного показа"}</p>}
        </div>
      </details>}
      {factor.code === "R1" && registryChecks.map((check, index) => {
        const sourceUrl = externalUrl(check.sourceUrl);
        return <details className="notice registry-review" data-registry-state={check.state} key={index}>
        <summary><Badge tone="yellow">{lang === "kz" ? "Алдын ала тексеру" : "Предварительная проверка"}</Badge> <strong>{lang === "kz" ? "ҚТК Тұрғын үй порталының тексерілген нәтижелерінен табылмады" : "Не найден в проверенной выдаче Жилищного портала КЖК"}</strong></summary>
        <p>{lang === "kz" ? "Бұл тек осы тексерудің нәтижесі. Ол құрылыстың заңсыздығын немесе ақша тартуға басқа негіздердің жоқтығын дәлелдемейді және тәуекел балдарын қоспайды." : "Это результат конкретной проверки выдачи. Он не доказывает незаконность строительства или отсутствие других оснований привлечения денег и не начисляет рисковые баллы."}</p>
        <Metadata rows={[
          { label: lang === "kz" ? "Тексерілген күні" : "Проверено", value: date(check.checkedAt, lang) },
          { label: lang === "kz" ? "Сұрау" : "Запрос", value: check.query ?? dictionary(lang).notEstablished },
          ...(check.cityId ? [{ label: lang === "kz" ? "Тексерудегі қала ID" : "ID города в проверке", value: check.cityId }] : []),
        ]} />
        {check.reason && <p>{check.reason}</p>}
        <div className="actions">{sourceUrl && <a href={sourceUrl} target="_blank" rel="noreferrer">{lang === "kz" ? "Тексеру дереккөзі" : "Источник проверки"} ↗</a>}{check.provenance && <Link href={href(`/materials/${encodeURIComponent(check.provenance.materialId)}`, lang, { version: check.provenance.materialVersionId, report: report?.id, from })}>{lang === "kz" ? "Сақталған дереккөз нұсқасы" : "Сохранённая версия источника"} →</Link>}</div>
      </details>; })}
    </article>)}</div>
    {signal && signalVersion && csrf && returnTo && <section className="project-decision-actions" data-signal-version={signalVersion.id}>
      <h3>{dictionary(lang).action}</h3>
      <Metadata rows={[
        { label: dictionary(lang).version, value: `${signalVersion.version} — ${signalVersion.id}` },
        { label: dictionary(lang).scope, value: signalVersion.risk.scope.partIds.map(id => projectParts?.find(part => part.id === id)?.name ?? report?.body.projectSnapshot?.parts.find(part => part.id === id)?.name ?? id).join(", ") || dictionary(lang).project },
        { label: dictionary(lang).status, value: label(latestDecision ? latestDecision.action === "confirm" ? "confirmed" : "returned" : "new", lang) },
      ]} />
      {decisions.map(decision => <article className="finding" key={decision.id}>
        <h4>{decision.action === "confirm" ? dictionary(lang).confirm : dictionary(lang).return}</h4>
        <Metadata rows={[
          { label: dictionary(lang).actor, value: decision.actorId },
          { label: dictionary(lang).role, value: decision.actorRole === "admin" ? dictionary(lang).admin : dictionary(lang).analyst },
          { label: dictionary(lang).time, value: date(decision.createdAt, lang) },
          { label: dictionary(lang).version, value: decision.signalVersionId },
        ]} />
        <p>{decision.reason}</p>
      </article>)}
      <AdminForm endpoint="/api/work" action="signal-review" csrf={csrf} returnTo={returnTo} lang={lang}>
        <input type="hidden" name="signalId" value={signal.id} />
        <input type="hidden" name="versionId" value={signalVersion.id} />
        <ReasonField lang={lang} label={dictionary(lang).reviewReason} />
        <div className="actions">
          <button name="decision" value="confirm">{dictionary(lang).confirm}</button>
          <button name="decision" value="return" className="secondary">{dictionary(lang).return}</button>
        </div>
      </AdminForm>
    </section>}
  </section>;
}

function SourceFacts({ groups, lang, compact = false }: { groups: ReportSourceFactView[]; lang: Language; compact?: boolean }) {
  if (!groups.length) return null;
  const t = dictionary(lang);
  return <section id="source-facts"><h2>{lang === "kz" ? "Дереккөздердегі мәліметтер" : "Сведения из источников"}</h2>
    {groups.map(group => <details className="map-geometry-details" open={!compact} key={group.id}>
      <summary>{group.title} — {t.version} {group.version}</summary>
      <p className="muted">{group.publisher} — <Link href={group.href}>{lang === "kz" ? "Дереккөз нұсқасын ашу" : "Открыть версию источника"} →</Link></p>
      {group.sections.map((section, index) => <div key={index}><h3>{section.title}</h3><Metadata rows={section.rows} /></div>)}
    </details>)}
  </section>;
}

function ReportFinding({ finding, lang, compact = false }: { finding: FindingView; lang: Language; compact?: boolean }) {
  const t = dictionary(lang);
  return <article className={compact ? "finding" : "report-finding"} id={`finding-${finding.id}`} data-reveal>
    <p className="eyebrow brand-color">{finding.kind}</p><h3>{finding.text}</h3>{finding.explanation && <p>{finding.explanation}</p>}
    <Metadata rows={[{ label: t.scope, value: finding.scope }, { label: t.eventDate, value: finding.date }]} />
    <div className="evidence-list" aria-label={t.evidence}>{groupReportEvidence(finding.evidence).map(({ source, selections }, index) => {
      const differentLocations = selections.some(item => item.locator !== source.locator);
      return <figure className="evidence" key={index}>
        {selections.filter(item => item.quote).map((item, quoteIndex) => <blockquote key={quoteIndex}><p>{item.quote}</p>{differentLocations && <cite>{item.locator}</cite>}</blockquote>)}
        <figcaption><Link href={source.href}>{source.title}</Link>{source.sourceUrl && <a href={source.sourceUrl} target="_blank" rel="noreferrer">{source.publisher ?? source.sourceUrl} ↗</a>}{!!source.authors?.length && <span>{source.authors.join(", ")}</span>}{!differentLocations && <span>{source.locator}</span>}<small>{source.version}</small></figcaption>
      </figure>;
    })}</div>
    {finding.laws.map((law, index) => <aside className="law" key={index}><strong>{t.applicableLaw}: </strong>{law.href ? <Link href={law.href}>{law.label}</Link> : law.label}<blockquote>{law.quote}</blockquote></aside>)}
  </article>;
}

export async function StoredReport({ state, materials, lang, selected, partId, title, from }: { state: ReportState; materials: Material[]; lang: Language; selected?: ReportVersion | null; partId?: string; title?: string; from?: string }) {
  const t = dictionary(lang);
  const report = selected === undefined ? state.report : selected;
  const status = selected === null ? "missing" : state.status;
  const view = report ? await reportView(report, materials, lang, partId, from) : null;
  const unknownGroups = view?.unknownGroups ?? [];
  const movedIds = new Set(view?.unknownGroups.flatMap(group => group.findings.map(finding => finding.id)));
  const findings = view?.findings.filter(finding => !movedIds.has(finding.id)) ?? [];
  const gaps = [...new Set(view?.coverage.gaps ?? [])].filter(gap => !view?.unknowns.includes(gap));
  const groups = view && !partId ? [{ title: t.strengths, values: view.strengths }, { title: t.concerns, values: view.concerns }, { title: t.contradictions, values: view.contradictions }, { title: t.changes, values: view.changes }] : [];
  return <section id="report" className="report-compact" lang={report?.body.language === "kk" ? "kk" : "ru"}>
    <h2>{title ?? t.report}</h2>
    {report && view ? <>
      {report.authoredFixture && <Badge tone="demo">{t.synthetic}</Badge>}
      {!partId && <p className="report-summary">{view.summary}</p>}
      {!partId && <RiskBreakdown report={report} materials={materials} lang={lang} from={from} />}
      <SourceFacts groups={reportSourceFactViews(report, materials, lang, partId, from)} lang={lang} compact />
      {findings.map(finding => <ReportFinding finding={finding} lang={lang} compact key={finding.id} />)}
      <div className="summary-grid">{groups.filter(group => group.values.length > 0).map(group => <section className="panel" key={group.title}><h2>{group.title}</h2><ul>{group.values.map((text, index) => <li key={index}>{text}</li>)}</ul></section>)}</div>
      {(unknownGroups.length > 0 || (!partId && gaps.length > 0)) && <section><h2>{t.unknowns}</h2>{unknownGroups.map((group, index) => <div key={index}><ul>{group.texts.map((text, textIndex) => <li key={textIndex}>{text}</li>)}</ul>{group.findings.map(finding => <ReportFinding finding={finding} lang={lang} compact key={finding.id} />)}</div>)}{!partId && gaps.length > 0 && <ul>{gaps.map((gap, index) => <li key={index}>{gap}</li>)}</ul>}</section>}
      {partId && !findings.length && !unknownGroups.length && <p className="muted">{lang === "kz" ? "Бұл блок бойынша қорытынды жарияланбаған" : "Выводы по этому блоку ещё не опубликованы"}</p>}
      {report.subject.type !== "project" && <p><Link href={href(`/reports/${encodeURIComponent(report.id)}`, lang, { from })}>{t.openReport} →</Link></p>}
      {(lang === "kz" && report.body.language !== "kk") || (lang === "ru" && report.body.language === "kk") ? <p className="muted">{lang === "kz" ? "Есеп орыс тілінде жарияланған" : "Отчёт опубликован на казахском языке"}</p> : null}
      {status !== "ready" && <p className="notice">{label(status, lang)} — {t.report} {date(report.publishedAt, lang)}</p>}
      <details className="map-geometry-details"><summary>{lang === "kz" ? "Есеп нұсқасы" : "Версия отчёта"} {report.version}</summary><Metadata rows={[{ label: t.prepared, value: date(report.generatedAt, lang) }, { label: t.published, value: date(report.publishedAt, lang) }, { label: t.cutoff, value: date(report.observationCutoffAt, lang) }, { label: t.reportLanguage, value: report.body.language === "kk" ? "Қазақша" : "Русский" }, { label: t.scope, value: report.body.scope.partIds.map(id => report.body.projectSnapshot?.parts.find(part => part.id === id)?.name ?? t.notEstablished).join(", ") || t.all }]} />{state.history.map(version => <p key={version.id}><Link href={href(`/reports/${encodeURIComponent(version.id)}`, lang, { from })}>{t.version} {version.version} — {date(version.publishedAt, lang)}</Link></p>)}</details>
    </> : <p className="muted">{t.noReport}</p>}
  </section>;
}

export async function ReportDocument({ report, materials, lang, from }: { report: ReportVersion; materials: Material[]; lang: Language; from: string }) {
  const t = dictionary(lang);
  const view = await reportView(report, materials, lang, undefined, from);
  const evidence = evidenceViews(materials, lang, report.id, from);
  const snapshot = report.body.projectSnapshot;
  const hasRisk = report.subject.type !== "company" || !!snapshot?.risk;
  const selectedEvidence = view.findings.flatMap(finding => finding.evidence)[0] ?? evidence.find(item => materials.some(material => material.versions.some(version => report.inputVersionIds.includes(version.sourceVersionId) && version.fragments.some(fragment => fragment.id === item.id))));
  const source = selectedEvidence ? materials.find(material => material.versions.some(version => version.fragments.some(fragment => fragment.id === selectedEvidence.id))) : materials.find(material => material.versions.some(version => report.inputVersionIds.includes(version.sourceVersionId)));
  const sourceVersion = source?.versions.find(version => report.inputVersionIds.includes(version.sourceVersionId) && (!selectedEvidence || version.fragments.some(fragment => fragment.id === selectedEvidence.id)));
  const sourcePreview = source && sourceVersion && isStructuredMaterial(source, sourceVersion)
    ? mapStructuredMaterialFields(source, sourceVersion, lang).flatMap(group => group.rows).slice(0, 4)
    : null;
  const terms = materials.flatMap(material => material.rights === "public" ? material.versions.filter(version => report.inputVersionIds.includes(version.sourceVersionId)).flatMap(version => version.terms.map(term => ({ ...term, material, version }))) : []);
  const movedIds = new Set(view.unknownGroups.flatMap(group => group.findings.map(finding => finding.id)));
  const findings = view.findings.filter(finding => !movedIds.has(finding.id));
  const gaps = [...new Set(view.coverage.gaps)].filter(gap => !view.unknowns.includes(gap));
  const hasChronology = view.timeline.length > 0 || !!snapshot?.deadlines.length || !!snapshot?.parts.some(part => part.deadlines.length);
  const sourceFacts = reportSourceFactViews(report, materials, lang, undefined, from);
  const sections = [{ id: "summary", title: t.summary }, ...(hasRisk ? [{ id: "risk-factors", title: lang === "kz" ? "Балл негіздемесі" : "Обоснование баллов" }] : []), ...(sourceFacts.length ? [{ id: "source-facts", title: lang === "kz" ? "Дереккөздердегі мәліметтер" : "Сведения из источников" }] : []), ...(snapshot ? [{ id: "bases", title: t.basis }] : []), ...(findings.length ? [{ id: "findings", title: t.details }] : []), ...(terms.length ? [{ id: "terms", title: t.conditions }] : []), ...(hasChronology ? [{ id: "construction", title: t.timeline }] : []), ...(view.unknownGroups.length || gaps.length ? [{ id: "gaps", title: t.unknowns }] : []), { id: "sources", title: t.sources }];
  return <div className="report-layout">
    <nav className="report-toc no-print" aria-label={lang === "kz" ? "Есеп мазмұны" : "Содержание отчёта"}><strong>{lang === "kz" ? "Есепте" : "В отчёте"}</strong>{sections.map(section => <a href={`#${section.id}`} key={section.id}>{section.title}</a>)}</nav>
    <div className="report-body" lang={report.body.language === "kk" ? "kk" : "ru"}>
      <section id="summary"><h2>{t.summary}</h2><p className="report-summary">{view.summary}</p>
        {snapshot && <div className="report-priority"><Score value={snapshot.risk?.score ?? snapshot.score} zone={snapshot.risk?.zone ?? snapshot.zone} unknownCount={snapshot.risk?.unknownCount ?? snapshot.unknownCount} lang={lang} /><div><strong>{lang === "kz" ? "Тексеру басымдығы" : "Приоритет проверки"}</strong><small>{label(snapshot.dataAvailability, lang)}</small></div></div>}
        {report.authoredFixture && <Badge tone="demo">{t.synthetic}</Badge>}{[{ title: t.strengths, values: view.strengths }, { title: t.concerns, values: view.concerns }, { title: t.contradictions, values: view.contradictions }, { title: t.changes, values: view.changes }].filter(group => group.values.length).map(group => <div key={group.title}><h3>{group.title}</h3><ul>{group.values.map((value, index) => <li key={index}>{value}</li>)}</ul></div>)}
      </section>
      {hasRisk && <div id="risk-factors"><RiskBreakdown report={report} materials={materials} lang={lang} from={from} /></div>}
      <SourceFacts groups={sourceFacts} lang={lang} />
      {snapshot && <section id="bases"><h2>{t.basis}</h2><Bases items={snapshot.bases} evidence={evidence} lang={lang} />{snapshot.parts.map(part => <div key={part.id}><h3>{part.name}</h3><Bases items={part.bases} evidence={evidence} lang={lang} /></div>)}</section>}
      {findings.length > 0 && <section id="findings"><h2>{t.details}</h2>{findings.map(finding => <ReportFinding finding={finding} lang={lang} key={finding.id} />)}</section>}
      {!!terms.length && <section id="terms"><h2>{t.conditions}</h2>{terms.map((term, index) => <div className="term-row" key={index}><span>{term.label}</span><div><p>{term.value}</p>{term.evidenceIds.length ? term.evidenceIds.map(id => evidence.find(item => item.id === id)).filter(item => !!item).map(item => <p key={item.id}><Link href={item.href}>{item.title} — {item.locator} →</Link></p>) : <Link href={href(`/materials/${encodeURIComponent(term.material.id)}`, lang, { version: term.version.id, from })}>{term.material.title} →</Link>}</div></div>)}</section>}
      {hasChronology && <section id="construction"><h2>{lang === "kz" ? "Мерзімдер мен тарих" : "Сроки и история"}</h2>{snapshot && <>{snapshot.deadlines.length > 0 && <Deadlines items={snapshot.deadlines} evidence={evidence} lang={lang} prefix="report-deadline" />}{snapshot.parts.filter(part => part.deadlines.length).map(part => <div key={part.id}><h3>{part.name}</h3><Deadlines items={part.deadlines} evidence={evidence} lang={lang} prefix={`report-part-${part.id}`} /></div>)}</>}{view.timeline.length > 0 && <Timeline items={view.timeline} labels={t} idPrefix="report-event" />}</section>}
      {(view.unknownGroups.length > 0 || gaps.length > 0) && <section id="gaps"><h2>{lang === "kz" ? "Жетіспейтін материалдар" : "Недостающие материалы"}</h2>{view.unknownGroups.map((group, index) => <div key={index}><ul>{group.texts.map((text, textIndex) => <li key={textIndex}>{text}</li>)}</ul>{group.findings.map(finding => <ReportFinding finding={finding} lang={lang} key={finding.id} />)}</div>)}{gaps.length > 0 && <ul>{gaps.map((gap, index) => <li key={index}>{gap}</li>)}</ul>}</section>}
      <section id="sources"><h2>{lang === "kz" ? "Есеп дереккөздері" : "Источники отчёта"}</h2><SourceList materials={materials} lang={lang} versions={report.inputVersionIds} from={from} />
      </section>
    </div>
    <aside className="report-aside">{source && <><div className="source-preview"><p className="eyebrow brand-color">{selectedEvidence?.locator ?? label(source.kind, lang)}</p><h3>{selectedEvidence?.title ?? sourceVersion?.title ?? source.title}</h3>{sourcePreview !== null ? <div className="document-excerpt">{sourcePreview.length ? <Metadata rows={sourcePreview} /> : <p className="muted">{lang === "kz" ? "Алдын ала қарауға арналған ашық өрістер жоқ. Дереккөз нұсқасын ашыңыз." : "Открытых полей для предпросмотра нет. Откройте версию источника."}</p>}</div> : selectedEvidence?.quote && <div className="document-excerpt"><blockquote>{selectedEvidence.quote}</blockquote></div>}{selectedEvidence?.sourceUrl && <p><a href={selectedEvidence.sourceUrl} target="_blank" rel="noreferrer">{selectedEvidence.publisher ?? source.sourceName} ↗</a>{!!selectedEvidence.authors?.length && <small>{selectedEvidence.authors.join(", ")}</small>}</p>}<Link className="button" href={selectedEvidence?.href ?? href(`/materials/${encodeURIComponent(source.id)}`, lang, sourceVersion ? { version: sourceVersion.id, report: report.id, from } : { report: report.id, from })}><Icon name="document" size={16} />{lang === "kz" ? "Дереккөзді ашу" : "Открыть источник"}</Link></div>{sourceVersion && <><h2 style={{ marginTop: 28, fontSize: 28 }}>{lang === "kz" ? "Дереккөз деректемелері" : "Реквизиты источника"}</h2><Metadata rows={[{ label: t.issuedDate, value: sourcedDate(sourceVersion.sourceCreatedAt, lang, false) }, { label: t.publicationDate, value: sourcedDate(sourceVersion.publishedAt, lang, false) }, { label: t.fetchedDate, value: date(sourceVersion.fetchedAt, lang) }]} />{!selectedEvidence?.sourceUrl && externalUrl(source.url) && <p><a href={externalUrl(source.url)!} target="_blank" rel="noreferrer">{source.sourceName || (lang === "kz" ? "Түпнұсқа жарияланым" : "Оригинальная публикация")} ↗</a></p>}</>}</>}</aside>
  </div>;
}
