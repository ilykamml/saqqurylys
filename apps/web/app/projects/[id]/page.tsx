import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { headers } from "next/headers";
import { getProject, getReport, getSignals, readProjectNeighborhood } from "@saq/db";
import { Badge, Metadata, Timeline } from "@saq/ui";
import type { TimelineEvent } from "@saq/domain";
import { ProjectDetails, Deadlines } from "../../../components/project-details";
import { ProjectNeighborhood } from "../../../components/project-neighborhood";
import { ProjectTimeline } from "../../../components/project-timeline";
import { ProjectRiskEvidence, ReportDocument } from "../../../components/stored-report";
import { ImageGallery } from "../../../components/image-gallery";
import { CompareToggle } from "../../../components/comparison-selection";
import { Score, SourceList } from "../../../components/document-ui";
import { ProjectReturnLink } from "../../../components/project-return-link";
import { ProjectContentTabs } from "../../../components/project-content-tabs";
import { date, dictionary, href, label, language, one, type SearchValues } from "../../../lib/i18n";
import { evidenceViews, externalUrl, loadMaterials, mapGeometryView, projectTimelineSources, reportView, timelineViews } from "../../../lib/present";
import { catalogueLocation } from "../../../lib/catalogue-location";
import { projectGallery } from "../../../lib/gallery";
import { currentStaff } from "../../../lib/auth";
import { CollectionRefresh } from "../../../components/collection-refresh";
import { PrintButton } from "../../../components/print-button";
import { ProjectOverview } from "../../../components/project-overview";
import { isStructuredMaterial, mapStructuredMaterialFields } from "../../../lib/structured-material";
import { OpenedVersion } from "../../../components/opened-version";
import { openedVersionToken } from "../../../lib/view-receipts";
import { ProjectResearchControls } from "../../../components/project-research-controls";
import { AdminNotice } from "../../../components/admin-fields";
import { isAdminHost, webOrigins } from "../../../lib/host-policy";

export default async function ProjectPage({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<SearchValues> }) {
  const [{ id }, query] = await Promise.all([params, searchParams]);
  const lang = language(query.lang); const t = dictionary(lang);
  const staff = await currentStaff();
  const canManage = staff?.role === "admin" && isAdminHost(await headers());
  const project = await getProject(id, staff ? { readingActor: staff } : undefined);
  if (!project) notFound();
  if (project.identityStatus !== "confirmed" && !staff) notFound();
  const reportId = one(query.report);
  if (project.redirectedTo && !reportId) redirect(href(`/projects/${encodeURIComponent(project.redirectedTo)}`, lang, { from: one(query.from), tab: one(query.tab), part: one(query.part) }));
  const selectedReport = reportId ? await getReport(reportId) : null;
  if (reportId && (!selectedReport || selectedReport.subject.type !== "project" || selectedReport.subject.id !== project.id)) notFound();
  const visibleMaterialIds = [...new Set([...project.materialIds, ...(project.acquiredMaterialIds ?? []), ...project.timeline.flatMap(event => event.materialIds)])];
  const [materials, gallery, neighborhood, signals] = await Promise.all([loadMaterials(visibleMaterialIds, selectedReport?.id ?? project.report.report?.id), projectGallery(project), readProjectNeighborhood(project.id), staff && !selectedReport ? getSignals(project.id) : Promise.resolve([])]);
  const partId = one(query.part);
  const selectedPart = project.parts.find(part => part.id === partId);
  if (partId && !selectedPart) notFound();
  const displayStage = selectedPart?.stage ?? project.stage;
  const from = one(query.from);
  const catalogueHref = catalogueLocation(from) ?? href("/", lang, project.cityId ? { regionId: project.cityId } : {});
  const path = `/projects/${encodeURIComponent(project.id)}`;
  const liveHref = href(path, lang, { ...(from ? { from: catalogueHref } : {}), ...(partId ? { part: partId } : {}) });
  const projectHref = href(path, lang, { ...(from ? { from: catalogueHref } : {}), ...(partId ? { part: partId } : {}), ...(reportId ? { report: reportId } : {}) });
  const developerStatements = (project.developerStatements ?? []).filter(statement => !selectedPart || !statement.partIds.length || statement.partIds.includes(selectedPart.id));
  const sourceDeveloperNames = [...new Set(developerStatements.map(statement => statement.name))].join(" / ");
  const companyLabel = !project.companyId && sourceDeveloperNames
    ? `${sourceDeveloperNames} (${lang === "kz" ? "дереккөз бойынша" : "по источнику"})` : project.companyName;
  const developerEvidence = developerStatements.length > 0 && <div className="project-developer-sources">
    {!project.companyId && <p className="muted">{lang === "kz" ? "Дереккөздегі атау. Заңды тұлғамен байланыс расталмаған." : "Наименование из источника. Связь с юридическим лицом не подтверждена."}</p>}
    <ul>{developerStatements.map(statement => <li key={`${statement.materialVersionId}:${statement.name}`}>
      <strong>{statement.name}</strong> — {statement.sourceName}.{" "}
      <Link href={href(`/materials/${encodeURIComponent(statement.materialId)}`, lang, { version: statement.materialVersionId, from: projectHref })}>{lang === "kz" ? "Дереккөзді ашу" : "Открыть источник"} →</Link>
      <q>{statement.provenance.quote}</q>
      {statement.partIds.length > 0 && <span className="muted"> ({statement.partIds.map(id => project.parts.find(part => part.id === id)?.name ?? id).join(", ")})</span>}
    </li>)}</ul>
  </div>;
  const evidence = evidenceViews(materials.filter(material => project.materialIds.includes(material.id)), lang, undefined, projectHref);
  const report = project.report.report;
  const currentSignal = signals.find(signal => signal.versions.some(version => version.id === signal.currentVersionId && version.reportVersionId === report?.id));
  const savedRisk = report?.body.riskAssessment ?? report?.body.projectSnapshot?.risk;
  const risk = savedRisk ?? project.risk;
  const geometries = [...project.geometries, ...project.parts.flatMap(part => part.geometries)].filter((item, index, all) => all.findIndex(other => other.id === item.id) === index).map(mapGeometryView);
  const materialIds = new Set(selectedPart?.bases.flatMap(basis => basis.materialId ? [basis.materialId] : []) ?? []);
  const currentMaterials = materials.filter(material => visibleMaterialIds.includes(material.id) && !material.metadata?.supersededByMaterialId);
  // Pair only the read model's validated current phase evidence; private capture metadata is not a public contract.
  const phaseSourceIds = new Map<string, string[]>();
  for (const source of project.phaseSources ?? []) {
    const part = project.parts.find(part => part.id === source.partId && part.name === source.partName);
    if (!part) continue;
    const official = currentMaterials.find(material => material.id === source.official.materialId && material.url === source.official.sourceUrl
      && ["homeportal-search", "homeportal-detail"].includes(material.sourceId)
      && material.versions.some(version => version.id === material.currentVersionId && version.sourceVersionId === source.official.sourceVersionId));
    const parcel = currentMaterials.find(material => material.id === source.parcel.materialId && material.sourceId === "egkn"
      && material.versions.some(version => version.id === material.currentVersionId && version.sourceVersionId === source.parcel.sourceVersionId)
      && part.geometries.some(geometry => geometry.id.startsWith("geometry-phase-") && geometry.sourceVersionId === source.parcel.sourceVersionId));
    if (!official || !parcel) continue;
    for (const material of [official, parcel]) phaseSourceIds.set(material.id, [...new Set([...(phaseSourceIds.get(material.id) ?? []), part.id])]);
  }
  const scopedCandidates = selectedPart ? currentMaterials.filter(material => materialIds.has(material.id) || phaseSourceIds.get(material.id)?.includes(selectedPart.id) || material.links.some(link => link.subject.id === project.id && (!link.partIds.length || link.partIds.includes(selectedPart.id)))) : currentMaterials;
  const rejectedMaterials = scopedCandidates.filter(material => {
    if (project.materialProcessingStatuses?.[material.id] === "active" || phaseSourceIds.has(material.id)
      || material.links.some(link => link.confirmed && (link.subject.type === "company" || link.subject.type === "project" && link.subject.id === project.id))) return false;
    const version = material.versions.find(version => version.id === material.currentVersionId);
    const checks = material.metadata.identityChecks;
    if (!version || material.metadata.identityContentHash !== version.significantHash || !checks || typeof checks !== "object") return false;
    const check = Reflect.get(checks, `project:${project.id}`);
    return check && typeof check === "object" && "status" in check && check.status === "unrelated";
  });
  const rejectedIds = new Set(rejectedMaterials.map(material => material.id));
  const scopedMaterials = scopedCandidates.filter(material => !rejectedIds.has(material.id));
  const materialStatusLabels: Record<string, string> = Object.fromEntries(rejectedMaterials.map(material => [material.id,
    lang === "kz" ? "Талдау бойынша ЖК-ге қатысы жоқ" : "По разбору не относится к ЖК"]));
  for (const material of scopedMaterials) {
    const direct = material.links.some(link => link.confirmed && link.subject.type === "project" && link.subject.id === project.id
      && (!selectedPart || !link.partIds.length || link.partIds.includes(selectedPart.id)));
    const companyOnly = !direct && material.links.some(link => link.confirmed && link.subject.type === "company");
    const processing = project.materialProcessingStatuses?.[material.id];
    const version = material.versions.find(version => version.id === material.currentVersionId);
    const state = version?.metadata?.materialCaptureStatus === "unavailable" ? (lang === "kz" ? "Түпнұсқа алынбады; оқылмады" : "Оригинал не получен; не прочитан")
      : processing === "active" ? (lang === "kz" ? "Өңделуде" : "Обрабатывается")
        : processing === "failed" || version?.extractionStatus === "failed" ? (lang === "kz" ? "Өңдеу қатесі" : "Ошибка обработки")
          : "";
    const relation = direct ? "" : companyOnly
      ? (lang === "kz" ? "Компания материалы" : "Материал компании")
      : phaseSourceIds.has(material.id)
        ? (lang === "kz" ? "Кезек дереккөзі" : "Источник очереди")
        : (lang === "kz" ? "Байланысы анықталмаған" : "Связь не установлена");
    const status = [state, relation].filter(Boolean).join(", ");
    if (status) materialStatusLabels[material.id] = status;
  }
  const confirmedProjectMaterials = scopedMaterials.filter(material => material.links.some(link => link.confirmed && link.subject.type === "project" && link.subject.id === project.id && (!selectedPart || !link.partIds.length || link.partIds.includes(selectedPart.id))));
  const historyHref = `${projectHref}&tab=history`;
  const projectFindingIds = new Set(report?.body.findings.filter(finding => (finding.projectId ?? (finding.subject.type === "project" ? finding.subject.id : null)) === project.id).map(finding => finding.id));
  const timelineEvidence = [...(report ? (await reportView(report, materials, lang, partId || undefined, projectHref)).findings.filter(finding => projectFindingIds.has(finding.id)).flatMap(finding => finding.evidence) : []), ...evidence];
  // Later material readings retain publication dates without adding events to project.timeline.
  // Expose those saved captures as publications, not inferred construction/legal events.
  const publicationEvents: TimelineEvent[] = confirmedProjectMaterials.flatMap(material => {
    const version = material.versions.find(item => item.id === material.currentVersionId);
    if (!version || project.timeline.some(event => event.materialIds.includes(material.id)
      && (event.id === version.sourceVersionId || event.evidenceIds.some(id => version.fragments.some(fragment => fragment.id === id))))) return [];
    const links = material.links.filter(link => link.confirmed && link.subject.type === "project" && link.subject.id === project.id);
    const partIds = links.some(link => !link.partIds.length) ? [] : [...new Set(links.flatMap(link => link.partIds))];
    return [{
      id: version.sourceVersionId, kind: "publication", title: version.title || material.title, description: "", status: "",
      eventDate: { value: null, precision: "unknown", provenance: "" },
      publishedAt: version.publishedAt.value, observedAt: version.fetchedAt, partIds, materialIds: [material.id],
      evidenceIds: version.fragments.map(fragment => fragment.id), legalEntityId: null, resolvesEventId: null,
    }];
  });
  const timeline = [...project.timeline, ...publicationEvents].sort((a, b) => (b.eventDate.value ?? b.publishedAt ?? "").localeCompare(a.eventDate.value ?? a.publishedAt ?? ""));
  const events = timelineViews(timeline, lang, materials, projectHref).map((event, index) => {
    const stored = timeline[index]!;
    const links = projectTimelineSources(stored, materials, timelineEvidence, lang, `${historyHref}#event-${encodeURIComponent(stored.id)}`);
    return { ...event, title: stored.kind === "publication" ? links[0]?.label || event.title : event.title,
      year: (stored.eventDate.value ?? stored.publishedAt)?.slice(0, 4) ?? (lang === "kz" ? "Күні белгісіз" : "Дата не установлена"),
      kind: stored.kind, partIds: stored.partIds, scope: stored.partIds.map(id => project.parts.find(part => part.id === id)?.name ?? t.notEstablished).join(", "), links };
  });
  const scopedEvents = selectedPart ? events.filter(event => !event.partIds.length || event.partIds.includes(selectedPart.id)) : events;
  const parts = project.parts.length ? [
    { href: href(path, lang, { ...(from ? { from: catalogueHref } : {}), ...(reportId ? { report: reportId } : {}) }), label: lang === "kz" ? "Барлық блоктар" : "Все блоки", current: !partId },
    ...project.parts.map(part => ({ href: href(path, lang, { part: part.id, ...(from ? { from: catalogueHref } : {}), ...(reportId ? { report: reportId } : {}) }), label: part.name, current: partId === part.id })),
  ] : [];
  return <main id="main" className="project-page" lang={lang === "kz" ? "kk" : "ru"}>
    <CollectionRefresh active={project.collectionActive === true || project.collectionStopping === true} />
    {staff && (selectedReport?.id ?? report?.id ?? project.risk?.id) && <OpenedVersion csrf={staff.csrf} token={openedVersionToken(staff, { kind: "assessment", subjectId: project.id, versionId: (selectedReport?.id ?? report?.id ?? project.risk?.id)! })} />}
    <ProjectReturnLink fallback={catalogueHref}>{t.catalogue}</ProjectReturnLink>
    {project.archivedAt && <p className="notice">{lang === "kz" ? "Каталогтан алынды. Материалдар мен тарих сақталған." : "Убран из каталога. Материалы и история сохранены."}</p>}
    <div className="page-heading"><div><h1>{project.name}</h1><div className="page-meta"><span>{project.address || project.city}</span>{project.companyId ? <Link href={href(`/companies/${encodeURIComponent(project.companyId)}`, lang, { from: projectHref })}>{project.companyName} →</Link> : companyLabel && <span>{companyLabel}</span>}{project.synthetic && <Badge tone="demo">{t.synthetic}</Badge>}</div></div>{!project.archivedAt && project.identityStatus === "confirmed" && <CompareToggle id={project.id} name={project.name} lang={lang} />}</div>
    {staff?.role === "admin" && <AdminNotice query={query} lang={lang} />}
    {staff && <ProjectResearchControls canManage={canManage} managementUrl={staff.role === "admin" && !canManage ? new URL(liveHref, webOrigins().admin).href : undefined} materialUrl={href("/work/materials", lang, { subject: project.id, subjectType: "project" })} csrf={staff.csrf} projectId={project.id} archived={!!project.archivedAt} stopping={project.collectionStopping === true} returnTo={liveHref} lang={lang} />}
    {selectedReport && <p className="notice">{lang === "kz" ? "Тарихи нұсқа төменде таңдалған. Нысан деректері мен жоғарғы бағалау ағымдағы бетке жатады." : "Ниже выбрана историческая версия. Сведения об объекте и оценка в шапке относятся к текущей странице."}</p>}
    <div className="project-hero"><ImageGallery projectId={project.id} name={project.name} initial={gallery} lang={lang} /><aside className="project-summary-card">
      {displayStage !== "unknown" && displayStage !== "commissioned" && <Badge>{label(displayStage, lang)}</Badge>}
      <Badge>{displayStage === "unknown" ? (lang === "kz" ? "Пайдалануға беру мәртебесі анықталмаған" : "Статус ввода не установлен") : displayStage === "commissioned" ? (lang === "kz" ? "Пайдалануға берілген" : "Сдан") : (lang === "kz" ? "Пайдалануға берілмеген" : "Не сдан")}</Badge>
      {risk ? <Score value={risk.score} zone={risk.zone} unknownCount={risk.unknownCount} lang={lang} /> : <p>{lang === "kz" ? "Тәуекел бағаланбаған" : "Риск не оценён"}</p>}
      <p className="muted">{savedRisk && report ? <>{lang === "kz" ? "Бағалау деректерінің шекті күні" : "Срез источников оценки"}: {date(report.observationCutoffAt, lang)}, {t.version.toLocaleLowerCase("ru")} {report.version}</> : risk ? <>{lang === "kz" ? "Сақталған бағалау" : "Сохранённая оценка"}: {date(risk.calculatedAt, lang)}</> : (lang === "kz" ? "Материалдар мен нысан деректері төменде қолжетімді." : "Материалы и сведения об объекте доступны ниже.")}</p>
      {report?.runnerVersion === "deterministic-project-risk-1" && <p className="muted">{lang === "kz" ? "Ережелер бойынша есептелген бағалау жаңартылды" : "Оценка по правилам обновлена"}: {date(report.generatedAt, lang)}</p>}
      <PrintButton label={lang === "kz" ? "Басып шығару және PDF" : "Печать и PDF"} />
    </aside></div>
    <ProjectContentTabs initialTab={one(query.tab)} parts={parts} scopeLabel={t.scope} lang={lang} projectHref={projectHref} tabs={[
      { id: "overview", label: lang === "kz" ? "Шолу" : "Обзор", content: <>
        <div className={`project-assessment-layout${selectedReport ? " is-historical" : ""}`}>
        <section id="report" className="panel project-assessment-risk">
          {!selectedReport && <ProjectRiskEvidence report={savedRisk ? report : null} risk={project.risk} materials={materials} lang={lang} from={`${projectHref}#report`} />}
          {selectedReport && <Metadata rows={[{ label: t.prepared, value: date(selectedReport.generatedAt, lang) }, { label: t.published, value: date(selectedReport.publishedAt, lang) }, { label: t.cutoff, value: date(selectedReport.observationCutoffAt, lang) }, { label: t.reportLanguage, value: selectedReport.body.language === "kk" ? "Қазақша" : "Русский" }, { label: t.scope, value: selectedReport.body.scope.partIds.map(id => selectedReport.body.projectSnapshot?.parts.find(part => part.id === id)?.name ?? t.notEstablished).join(", ") || t.all }]} />}
          {!selectedReport && risk && <p className="muted">{lang === "kz" ? "Бағалау күні" : "Дата оценки"}: {date(risk.calculatedAt, lang)}. {t.version}: {risk.rulesVersion}</p>}
          {!selectedReport && report?.runnerVersion === "deterministic-project-risk-1" && <p className="notice">{lang === "kz" ? "Бағалау сақталған дереккөздер бойынша R1–R6 ережелерімен есептелген. Модельдің жоба бойынша бөлек есебі жасалмаған. Материалдар жинағының толықтығы анықталмаған." : "Оценка рассчитана по правилам R1–R6 на сохранённых источниках. Отдельный модельный отчёт по проекту не создавался. Полнота сбора материалов не установлена."}</p>}
          {selectedReport?.runnerVersion === "deterministic-project-risk-1" && <p className="muted">{lang === "kz" ? "Бұл ережелер бойынша есептелген бағалаудың сақталған нұсқасы, модельдің қорытындысы емес." : "Это сохранённая версия оценки по правилам, а не модельное заключение."}</p>}
          {selectedReport ? <><h2>{lang === "kz" ? "Тарихи нұсқа" : "Историческая версия"} {selectedReport.version}</h2><p className="notice">{date(selectedReport.publishedAt, lang)}. {lang === "kz" ? "Төмендегі қорытындылар, баллдар мен дәлелдер сақталған нұсқаға жатады. Нысан деректері, материалдар мен жоба тарихы ағымдағы күйінде көрсетіледі." : "Выводы, баллы и доказательства ниже относятся к сохранённой версии. Сведения об объекте, материалы и история проекта остаются текущими."} <Link href={`${liveHref}#report`}>{lang === "kz" ? "Ағымдағы бетке" : "К текущей странице"} →</Link></p><ReportDocument report={selectedReport} materials={materials} lang={lang} from={`${projectHref}#report`} /></> : <p className="muted">{savedRisk && report ? `${lang === "kz" ? "Бағалау деректерінің шекті күні" : "Срез источников оценки"}: ${date(report.observationCutoffAt, lang)}. ` : ""}{lang === "kz" ? "Бағалау нақты дереккөз нұсқаларына сүйенеді. Әр фактордың негіздемесі мен дереккөз күнін тексеріңіз." : "Оценка относится к конкретным версиям источников. Проверяйте основание каждого фактора и дату источника."}</p>}
          {currentSignal && <div className="actions project-decision-actions"><Link className="button button-secondary" href={href(`/work/signals/${encodeURIComponent(currentSignal.id)}`, lang, { version: currentSignal.currentVersionId })}>{lang === "kz" ? "Осы бағалау бойынша шешім" : "Решение по этой оценке"} →</Link></div>}
          <details className="map-geometry-details"><summary>{lang === "kz" ? "Сақталған нұсқалар" : "Сохранённые версии"}</summary>{[...new Map([...(report ? [report] : []), ...project.report.history].map(version => [version.id, version])).values()].map(version => <p key={version.id}><Link href={`${href(path, lang, { report: version.id, ...(partId ? { part: partId } : {}), ...(from ? { from: catalogueHref } : {}) })}#report`}>{t.version} {version.version} — {date(version.publishedAt, lang)}</Link></p>)}</details>
        </section>
        <div className="project-assessment-main">
        {project.overview && <>{project.overviewInputFingerprint !== project.overview.fingerprint && <p className="notice">{lang === "kz" ? "Материалдар жиыны өзгерді. Төменде алдыңғы жиын бойынша жинақталған мәлімет берілген." : "Набор материалов изменился. Ниже — сводные сведения по предыдущему набору."}</p>}<ProjectOverview overview={project.overview} lang={lang} projectHref={projectHref} partId={partId} parts={project.parts} /></>}
        <section id="object-details" className="panel"><h2>{lang === "kz" ? "Жоба туралы не белгілі" : "Что известно о проекте"}</h2>
          <Metadata rows={[{ label: t.stage, value: label(selectedPart?.stage ?? project.stage, lang) }, ...(project.parts.length ? [{ label: t.blocks, value: selectedPart?.name ?? project.parts.map(part => part.name).join(", ") }] : []), { label: t.company, value: project.companyId ? <Link href={href(`/companies/${encodeURIComponent(project.companyId)}`, lang, { from: projectHref })}>{project.companyName}</Link> : companyLabel || t.notEstablished }, { label: lang === "kz" ? "Алынған материалдар" : "Полученные материалы", value: `${scopedMaterials.length}. ${lang === "kz" ? "Материалдар жинағының толықтығы анықталмаған" : "Полнота сбора материалов не установлена"}` }]} />
          {developerEvidence && <details className="map-geometry-details"><summary>{lang === "kz" ? "Дереккөздердегі құрылыс салушы" : "Застройщик по источникам"}</summary>{developerEvidence}</details>}
          {!project.overview && project.description && <p className="muted">{project.description}</p>}{project.formerNames.length > 0 && <p className="muted">{t.aliases}: {project.formerNames.join(", ")}</p>}
          {!project.overview && confirmedProjectMaterials.flatMap(material => {
            const version = material.versions.find(version => version.id === material.currentVersionId);
            if (!version || !isStructuredMaterial(material, version)) return [];
            const groups = mapStructuredMaterialFields(material, version, lang);
            return groups.length ? [<details className="map-geometry-details" key={material.id} open><summary>{version.title || material.title}</summary><p className="muted">{material.sourceName} — {t.version} {version.version}, {date(version.fetchedAt, lang)}. <Link href={href(`/materials/${encodeURIComponent(material.id)}`, lang, { version: version.id, from: `${projectHref}#object-details` })}>{lang === "kz" ? "Дереккөзді ашу" : "Открыть источник"} →</Link></p>{groups.map((group, index) => <div key={index}><h3>{group.title}</h3><Metadata rows={group.rows} />{group.notice && <p className="notice">{group.notice}</p>}</div>)}</details>] : [];
          })}
          <h3>{t.unknowns}</h3><ul>{!project.address && <li>{lang === "kz" ? "Мекенжай анықталмаған" : "Адрес не установлен"}</li>}{!project.companyId && <li>{lang === "kz" ? "Компаниямен байланыс расталмаған" : "Связь с компанией не подтверждена"}</li>}{!(selectedPart?.bases ?? project.bases).length && <li>{lang === "kz" ? "Ақша тарту негіздері анықталмаған" : "Основания привлечения денег не установлены"}</li>}{!(selectedPart?.deadlines ?? project.deadlines).length && <li>{lang === "kz" ? "Мерзімдер анықталмаған" : "Сроки не установлены"}</li>}</ul><p className="muted">{lang === "kz" ? "Деректердің жоқтығы бұзушылықты дәлелдемейді. Әр тұжырымның дереккөзін тексеріңіз." : "Отсутствие данных не доказывает нарушение. Проверяйте источник каждого утверждения."}</p>
        </section>
        <section className="panel" data-reveal><h2>{lang === "kz" ? "Соңғы оқиғалар мен жарияланымдар" : "Последние события и публикации"}</h2><Timeline items={scopedEvents.slice(0, 3)} labels={t} idPrefix="recent-event" /><Link href={historyHref} scroll={false}>{lang === "kz" ? "Жобаның толық тарихы" : "Вся история проекта"} →</Link></section>
        </div>
        </div>
      </> },
      { id: "documents", label: lang === "kz" ? "Материалдар" : "Материалы", content: <>
        <section id="documents" className="panel" data-reveal><h2>{lang === "kz" ? "Құжаттар және басқа материалдар" : "Документы и другие материалы"}</h2><SourceList materials={scopedMaterials.filter(material => material.sourceId !== "neighborhood-data")} materialStatusLabels={materialStatusLabels} lang={lang} from={`${projectHref}&tab=documents#documents`} /></section>
        {rejectedMaterials.length > 0 && <details className="panel"><summary>{lang === "kz" ? "ЖК-ге қатысы жоқ материалдар" : "Материалы, не отнесённые к ЖК"} ({rejectedMaterials.length})</summary><SourceList materials={rejectedMaterials} materialStatusLabels={materialStatusLabels} lang={lang} from={`${projectHref}&tab=documents#documents`} /></details>}
        {project.sourceUrls.length > 0 && <details id={selectedReport ? "live-sources" : "sources"} className="panel"><summary>{t.sources}</summary><ul>{project.sourceUrls.map(url => <li key={url}>{externalUrl(url) ? <a href={externalUrl(url)!} rel="noreferrer">{url}</a> : <span>{url}</span>}</li>)}</ul></details>}
      </> },
      { id: "construction", label: lang === "kz" ? "Құрылыс мерзімдері" : "Сроки строительства", content: <section id={selectedReport ? "live-construction" : "construction"} className="panel" data-reveal><h2>{lang === "kz" ? "Дереккөздердегі мерзімдер" : "Сроки по источникам"}</h2><p className="muted">{lang === "kz" ? "Сақталған дереккөздерде көрсетілген мерзімдер. Мерзімнің келуі жұмыстың аяқталғанын немесе нысанның пайдалануға берілгенін растамайды. Бұл құрылыс барысының есебі емес." : "Сроки, указанные в сохранённых источниках. Наступление даты не подтверждает завершение работ или ввод объекта. Это не отчёт о ходе строительства."}</p><Deadlines items={selectedPart?.deadlines ?? project.deadlines} evidence={evidence} lang={lang} prefix="live-deadline" /></section> },
      { id: "history", label: t.timeline, content: <section id="history"><h2>{lang === "kz" ? "Жоба оқиғалары мен материалдары" : "События и материалы проекта"}</h2><ProjectTimeline items={scopedEvents} parts={selectedPart ? [selectedPart] : project.parts} lang={lang} /></section> },
      { id: "company", label: t.company, content: <section id="participants"><h2>{companyLabel || t.company}</h2>{project.companyId && <p><Link href={href(`/companies/${encodeURIComponent(project.companyId)}`, lang, { from: projectHref })}>{lang === "kz" ? "Компания профилі" : "Профиль компании"} →</Link></p>}{developerEvidence}<ProjectDetails project={selectedPart ? { ...project, parts: [selectedPart] } : project} evidence={evidence} lang={lang} /></section> },
      { id: "neighborhood", label: lang === "kz" ? "Аудан" : "Район", content: <ProjectNeighborhood items={[{ id: project.id, name: project.name, point: project.point, image: gallery.items.find(item => item.imageUrl)?.imageUrl, score: project.score, zone: project.zone, unknownCount: project.unknownCount, geometries }]} data={neighborhood} lang={lang} styleUrl={externalUrl(process.env.MAP_STYLE_URL) ?? undefined} /> },
    ]} />
  </main>;
}
