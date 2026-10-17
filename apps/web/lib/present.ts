import "server-only";
import { getMaterial, getMaterialsForReport, getProject, getReport } from "@saq/db";
import type { Geometry, Material, Project, ProjectSummary, ReportVersion, SourcedDate, TimelineEvent } from "@saq/domain";
import type { CatalogueItemView, EvidenceView, FindingView, MapGeometryView, ReportView, TimelineView } from "@saq/ui";
import { date, dictionary, href, label, type Language } from "./i18n";
import { isStructuredMaterialFragment } from "./structured-material";
import { MAX_ARTICLE_QUOTATION_CHARACTERS } from "../../../packages/analysis-contracts/src/types";
import { documentReturnLocation } from "./catalogue-location";

export function externalUrl(value: string | null | undefined): string | null {
  if (!value) return null;
  try { const url = new URL(value); return ["http:", "https:"].includes(url.protocol) && !url.username && !url.password ? url.href : null; }
  catch { return null; }
}
export function sourcedDate(value: SourcedDate | null | undefined, lang: Language, includeProvenance = false): string {
  if (!value) return dictionary(lang).notEstablished;
  const formatted = value.end ? `${date(value.value, lang, value.timezone)} — ${date(value.end, lang, value.timezone)}` : date(value.value, lang, value.timezone);
  const zone = value.value?.includes("T") && value.timezone ? ` (${/^[+-]/.test(value.timezone) ? `UTC${value.timezone}` : value.timezone === "Z" ? "UTC" : value.timezone})` : "";
  return includeProvenance && value.provenance ? `${formatted}${zone} (${value.provenance})` : `${formatted}${zone}`;
}
export function preliminaryRegistryChecks(report: ReportVersion) {
  const projectId = report.subject.type === "project" ? report.subject.id : report.body.projectSnapshot?.id;
  const risk = report.body.riskAssessment ?? report.body.projectSnapshot?.risk;
  if (!projectId || risk?.factors.some(factor => factor.code === "R1" && factor.state === "confirmed")) return [];
  return report.body.registryChecks?.filter(check => check.registry === "khc_housing_portal" && check.projectId === projectId && check.state === "not_found") ?? [];
}
export function catalogueView(project: ProjectSummary, lang: Language): CatalogueItemView {
  return { id: project.id, name: project.name, href: href(`/projects/${encodeURIComponent(project.id)}`, lang), address: project.address, company: project.companyName, companyHref: project.companyId ? href(`/companies/${encodeURIComponent(project.companyId)}`, lang) : null, stage: label(project.stage, lang), score: project.score, zone: project.zone, zoneLabel: label(project.zone, lang), unknownCount: project.unknownCount, highlights: project.highlights, reportDate: date(project.reportAt, lang), updateStatus: label(project.updateStatus, lang), synthetic: project.synthetic, hasCoordinates: project.point !== null };
}
export function mapGeometryView(geometry: Geometry): MapGeometryView {
  return { id: geometry.id, kind: geometry.kind, geojson: { type: geometry.geojson.type, coordinates: geometry.geojson.coordinates }, accuracy: geometry.accuracy, method: geometry.method, sourceId: geometry.sourceId, relation: geometry.relation };
}
export async function loadMaterials(ids: string[], reportId?: string): Promise<Material[]> {
  const [results, reportMaterials] = await Promise.all([
    Promise.all([...new Set(ids)].map(id => getMaterial(id))),
    reportId ? getMaterialsForReport(reportId) : Promise.resolve([] as Material[]),
  ]);
  const combined = [...results.filter((item): item is Material => item !== null), ...reportMaterials];
  return combined.filter((item, index) => combined.findIndex(other => other.id === item.id) === index);
}
export function evidenceViews(materials: Material[], lang: Language, reportId?: string, from?: string): EvidenceView[] {
  return materials.flatMap(material => material.rights === "public" ? material.versions.flatMap(version => {
    const path = `/materials/${encodeURIComponent(material.id)}`;
    const returnFrom = documentReturnLocation(from ?? "", path);
    return version.fragments.filter(fragment => fragment.public).map(fragment => {
      const structured = isStructuredMaterialFragment(material, version, fragment);
      return {
        id: fragment.id, quote: structured || fragment.text.length > MAX_ARTICLE_QUOTATION_CHARACTERS ? "" : fragment.text, title: fragment.attribution?.title || version.title || material.title,
        publisher: fragment.attribution?.publisher ?? material.sourceName,
        sourceUrl: externalUrl(fragment.attribution?.sourceUrl ?? material.url) ?? undefined,
        authors: fragment.attribution?.authors,
        locator: structured ? (lang === "kz" ? "Дереккөз мәліметтері" : "Сведения из источника") : version.contentType.split(";")[0].trim() === "application/pdf" && fragment.page ? `${dictionary(lang).page} ${fragment.page}` : material.kind === "news" || version.metadata?.publicTextOnly === true ? (lang === "kz" ? "Жарияланымнан дәйексөз" : "Цитата из публикации") : (lang === "kz" ? "Дереккөзден үзінді" : "Фрагмент источника"),
        version: `${dictionary(lang).version} ${version.version}`,
        href: `${href(path, lang, { version: version.id, ...(reportId ? { report: reportId } : {}), ...(returnFrom ? { from: returnFrom } : {}) })}#fragment-${encodeURIComponent(fragment.id)}`,
      };
    });
  }) : []);
}
export interface PublicMaterialCitation { anchor: string; quote: string }
export function publicMaterialCitation(material: Material, version: Material["versions"][number], citation: NonNullable<ReportVersion["body"]["findings"][number]["evidenceCitations"]>[number]): PublicMaterialCitation | null {
  const fragment = version.fragments.find(item => item.public && item.id === citation.evidenceId);
  if (material.rights !== "public" || !fragment || fragment.materialId !== material.id || fragment.extractionVersion !== version.extractionVersion
    || citation.sourceVersionId !== version.sourceVersionId || citation.sourceVersionId !== fragment.sourceVersionId
    || !Number.isSafeInteger(citation.start) || !Number.isSafeInteger(citation.end) || citation.start < 0 || citation.end <= citation.start || citation.end > fragment.text.length
    || !citation.quote.trim() || citation.quote.length > MAX_ARTICLE_QUOTATION_CHARACTERS || fragment.text.slice(citation.start, citation.end) !== citation.quote) return null;
  return { anchor: `citation-${fragment.id}-${citation.start}-${citation.end}`, quote: citation.quote };
}
export function timelineViews(events: TimelineEvent[], lang: Language, materials?: Material[], from?: string): TimelineView[] {
  const t = dictionary(lang);
  return events.map(event => {
    let publication: SourcedDate | undefined;
    if (event.publishedAt && materials) for (const id of event.materialIds) {
      publication = materials.find(material => material.id === id)?.versions.find(version => version.publishedAt.value === event.publishedAt)?.publishedAt;
      if (publication) break;
    }
    return { id: event.id, title: event.title, description: event.description, date: event.eventDate.value ? sourcedDate(event.eventDate, lang, false) : "",
      published: event.publishedAt ? publication ? sourcedDate(publication, lang) : date(event.publishedAt, lang) : "",
      observed: event.observedAt ? date(event.observedAt, lang) : "", scope: event.partIds.join(", "), outcome: events.find(other => other.resolvesEventId === event.id)?.id ?? null,
      court: event.court ? [event.court.caseNumber, label(event.court.role, lang), event.court.instance, event.court.subject, `${t.outcome}: ${event.court.outcome ?? t.notEstablished}`, `${t.state}: ${event.court.effective === null ? t.notEstablished : label(event.court.effective ? "effective" : "not_effective", lang)}`].join("\n") : null,
      links: event.materialIds.map(id => {
        const path = `/materials/${encodeURIComponent(id)}`;
        return { href: href(path, lang, { from: documentReturnLocation(from ?? "", path) ?? undefined }), label: `${t.material}: ${id}` };
      }),
    };
  });
}

export interface ProjectTimelineSource {
  href: string; label: string; publisher?: string; sourceUrl?: string; quote?: string;
  extractionStatus?: string; reportStatus?: string; reportHref?: string;
}

/** Reuse only published, literal evidence from the exact capture represented by this event. */
export function projectTimelineSources(event: TimelineEvent, materials: Material[], evidence: EvidenceView[], lang: Language, from: string): ProjectTimelineSource[] {
  return [...new Set(event.materialIds)].map(id => {
    const material = materials.find(item => item.id === id);
    if (!material) return { href: href(`/materials/${encodeURIComponent(id)}`, lang, { from }), label: dictionary(lang).material };
    const quotation = material.rights === "public" ? evidence.find(item => item.quote.trim()
      && item.quote.length <= MAX_ARTICLE_QUOTATION_CHARACTERS
      && material.versions.some(version => version.fragments.some(fragment => fragment.public && fragment.id === item.id && fragment.text.includes(item.quote)
          && (event.evidenceIds.includes(fragment.id) || version.sourceVersionId === event.id)))) : undefined;
    const version = material.versions.find(item => quotation && item.fragments.some(fragment => fragment.id === quotation.id))
      ?? material.versions.find(item => item.fragments.some(fragment => event.evidenceIds.includes(fragment.id)))
      ?? material.versions.find(item => item.sourceVersionId === event.id)
      ?? material.versions.find(item => item.id === material.currentVersionId);
    const target = new URL(quotation?.href ?? href(`/materials/${encodeURIComponent(id)}`, lang, version ? { version: version.id } : {}), "https://catalogue.invalid");
    target.searchParams.set("from", from);
    const report = material.report.report;
    const matchingReport = version && report?.inputVersionIds.includes(version.sourceVersionId) ? report : null;
    return {
      href: `${target.pathname}${target.search}${target.hash}`, label: version?.title || material.title,
      publisher: quotation?.publisher ?? material.sourceName, sourceUrl: externalUrl(quotation?.sourceUrl ?? material.url) ?? undefined,
      quote: quotation?.quote, extractionStatus: version?.extractionStatus ?? "missing",
      reportStatus: matchingReport ? material.report.status : ["ready", "stale"].includes(material.report.status) ? "missing" : material.report.status,
      reportHref: matchingReport ? href(`/reports/${encodeURIComponent(matchingReport.id)}`, lang, { from: `${target.pathname}${target.search}${target.hash}` }) : undefined,
    };
  });
}
export async function reportView(report: ReportVersion, materials: Material[], lang: Language, partId?: string, from?: string): Promise<ReportView & { unknownGroups: { texts: string[]; findingIds: string[]; findings: FindingView[] }[] }> {
  const evidence = evidenceViews(materials, lang, report.id, from);
  const snapshot = report.body.projectSnapshot;
  const scopedFindings = partId ? report.body.findings.filter(finding => !finding.partIds.length || finding.partIds.includes(partId)) : report.body.findings;
  const projectIds = [...new Set(scopedFindings.flatMap(finding => finding.projectId && finding.projectId !== snapshot?.id ? [finding.projectId] : []))];
  const projects = new Map<string, Project | null>(await Promise.all(projectIds.map(async id => [id, await getProject(id)] as const)));
  const scope = (finding: ReportVersion["body"]["findings"][number]) => {
    const { subject, partIds, projectId } = finding;
    if (projectId) {
      const project = snapshot?.id === projectId ? snapshot : projects.get(projectId);
      if (!project || project.id !== projectId || project.identityStatus !== "confirmed" || project.redirectedTo) return dictionary(lang).notEstablished;
      return partIds.length ? `${project.name}: ${partIds.map(id => project.parts.find(part => part.id === id)?.name ?? dictionary(lang).notEstablished).join(", ")}` : project.name;
    }
    return partIds.length
      ? partIds.map(id => snapshot?.parts.find(part => part.id === id)?.name ?? dictionary(lang).notEstablished).join(", ")
      : subject.type === "material" ? materials.find(material => material.id === subject.id)?.versions.find(version => report.inputVersionIds.includes(version.sourceVersionId))?.title ?? materials.find(material => material.id === subject.id)?.title ?? label(subject.type, lang)
      : subject.type === "project" && snapshot?.id === subject.id && snapshot.identityStatus === "confirmed" && !snapshot.redirectedTo ? snapshot.name
      : snapshot?.participants.find(participant => participant.confirmed && participant.legalEntityId === subject.id)?.legalEntityName ?? label(subject.type, lang);
  };
  const scopedIds = partId ? new Set(scopedFindings.map(finding => finding.id)) : null;
  // Scope statements before merging overlapping links, so another part's text cannot enter a shared group.
  const unknowns = scopedIds ? report.body.unknowns.filter(statement => statement.finding_ids.some(id => scopedIds.has(id))) : report.body.unknowns;
  const findings: FindingView[] = scopedFindings.map(finding => ({ id: finding.id, kind: label(finding.kind, lang), text: finding.text, explanation: finding.explanation, scope: scope(finding), date: sourcedDate(finding.eventDate, lang, false), evidence: finding.evidenceIds.flatMap(id => {
    const item = evidence.find(item => item.id === id);
    if (!item) return [];
    const selected = finding.evidenceCitations?.filter(citation => citation.evidenceId === id);
    if (!selected?.length) return [item];
    const material = materials.find(material => material.versions.some(version => version.fragments.some(fragment => fragment.id === id)));
    const version = material?.versions.find(version => version.fragments.some(fragment => fragment.id === id));
    const fragment = version?.fragments.find(fragment => fragment.id === id);
    const structured = material && version && fragment ? isStructuredMaterialFragment(material, version, fragment) : false;
    const sourceHref = structured ? item.href.split("#", 1)[0]! : item.href;
    const capturedVersion = version && report.inputVersionIds.includes(version.sourceVersionId) ? version : null;
    return selected.map(citation => {
      const visible = material && capturedVersion ? publicMaterialCitation(material, capturedVersion, citation) : null;
      return { ...item, quote: structured ? "" : visible?.quote ?? "",
        href: visible && structured ? `${sourceHref}#${encodeURIComponent(visible.anchor)}` : item.href };
    });
  }), laws: finding.lawReferences.map(law => {
    const material = materials.find(item => item.versions.some(version => version.id === law.lawVersionId || version.sourceVersionId === law.lawVersionId));
    const version = material?.versions.find(item => item.id === law.lawVersionId || item.sourceVersionId === law.lawVersionId);
    const materialPath = material ? `/materials/${encodeURIComponent(material.id)}` : null;
    return { label: version ? `${version.title || material?.title}, ${dictionary(lang).version} ${version.version}` : dictionary(lang).applicableLaw, quote: law.quote, href: materialPath && version ? href(materialPath, lang, { version: version.id, from: documentReturnLocation(from ?? "", materialPath) ?? undefined }) : href(`/laws/${encodeURIComponent(law.chunkId ?? law.lawVersionId)}`, lang) };
  }) }));
  const unknownGroups: { texts: string[]; findingIds: string[]; findings: FindingView[] }[] = [];
  for (const statement of unknowns) {
    const text = statement.text;
    const ids = new Set(statement.finding_ids);
    const linked = findings.filter(finding => ids.has(finding.id) && report.body.findings.some(item => item.id === finding.id && item.kind === "unknown"));
    const matches = unknownGroups.filter(group => group.findings.some(finding => linked.some(item => item.id === finding.id)));
    const group = { texts: [...matches.flatMap(item => item.texts), text], findingIds: [...new Set([...matches.flatMap(item => item.findingIds), ...statement.finding_ids])], findings: [...new Map([...matches.flatMap(item => item.findings), ...linked].map(finding => [finding.id, finding])).values()] };
    for (const match of matches) unknownGroups.splice(unknownGroups.indexOf(match), 1);
    unknownGroups.push(group);
  }
  return {
    summary: report.body.summary, strengths: report.body.strengths, concerns: report.body.concerns, unknowns: unknowns.map(statement => statement.text), contradictions: report.body.contradictions, changes: report.body.changes_since_previous,
    findings, unknownGroups,
    timeline: timelineViews(report.body.timeline, lang, materials, from).map((event, index) => ({ ...event, scope: report.body.timeline[index]!.partIds.map(id => snapshot?.parts.find(part => part.id === id)?.name ?? dictionary(lang).notEstablished).join(", "), links: event.links.map((link, materialIndex) => ({ ...link, label: materials.find(material => material.id === report.body.timeline[index]!.materialIds[materialIndex])?.title ?? dictionary(lang).material })) })),
    coverage: { period: report.body.coverage.period, checkedAt: date(report.body.coverage.checkedAt, lang), earliest: date(report.body.coverage.earliestEventAt, lang), sources: report.body.coverage.checkedSources, gaps: report.body.coverage.gaps },
  };
}
export async function materialReport(material: Material, materialVersionId: string): Promise<ReportVersion | null> {
  const selected = material.versions.find(version => version.id === materialVersionId);
  if (!selected) return null;
  const sourceVersionId = selected.sourceVersionId;
  const newerVersions = material.versions.filter(version => version.version > selected.version && version.sourceVersionId !== sourceVersionId && !version.fragments.some(fragment => fragment.origin === "article_quotation")).map(version => version.sourceVersionId);
  const selectedEvidence = new Set(selected.fragments.map(fragment => fragment.id));
  const otherExtractionEvidence = new Set<string>();
  for (const version of material.versions) if (version.sourceVersionId === sourceVersionId) {
    for (const fragment of version.fragments) if (!selectedEvidence.has(fragment.id)) otherExtractionEvidence.add(fragment.id);
  }
  const matches = (report: ReportVersion | null): report is ReportVersion => {
    if (!report || !report.inputVersionIds.includes(sourceVersionId) || newerVersions.some(id => report.inputVersionIds.includes(id))) return false;
    if (report.body.sourceFacts?.some(fact => fact.materialId === material.id && fact.sourceVersionId === sourceVersionId
      && (fact.materialVersionId !== selected.id || fact.extractionVersion !== selected.extractionVersion))) return false;
    return !report.body.findings.some(finding => finding.evidenceIds.some(id => otherExtractionEvidence.has(id)));
  };
  if (matches(material.report.report)) return material.report.report;
  const history = await Promise.all(material.report.history.filter(item => item.id !== material.report.report?.id).map(item => getReport(item.id)));
  return history.filter(matches).sort((left, right) => right.version - left.version)[0] ?? null;
}

export interface MaterialContextView { title: string; rows: { label: string; value: string }[]; note?: string }
export function materialContextViews(material: Material, versionId: string | undefined, lang: Language): MaterialContextView[] {
  const t = dictionary(lang);
  const version = material.versions.find(item => item.id === versionId);
  const metadata: Record<string, unknown> = version?.metadata ?? (version?.id === material.currentVersionId ? material.metadata : {});
  const views: MaterialContextView[] = [];
  const field = (record: Record<string, unknown>, key: string): string => typeof record[key] === "string" && record[key] ? String(record[key]) : t.notEstablished;
  if (material.kind === "court_act") {
    const court = metadata.court && typeof metadata.court === "object" && !Array.isArray(metadata.court) ? metadata.court as Record<string, unknown> : {};
    views.push({
      title: lang === "kz" ? "Сот материалы туралы мәліметтер" : "Сведения о судебном материале",
      rows: [
        { label: lang === "kz" ? "Іс нөмірі" : "Номер дела", value: field(court, "caseNumber") },
        { label: t.role, value: label(field(court, "companyRole"), lang) },
        { label: lang === "kz" ? "Дау мәні" : "Предмет спора", value: field(court, "subject") },
        { label: lang === "kz" ? "Сот сатысы" : "Инстанция", value: field(court, "instance") },
        { label: t.outcome, value: field(court, "outcome") },
        { label: t.state, value: typeof court.effective === "boolean" ? label(court.effective ? "effective" : "not_effective", lang) : t.notEstablished },
        { label: lang === "kz" ? "Шағымдану" : "Обжалование", value: field(court, "appeal") },
      ],
      note: lang === "kz" ? "Талап арыздың немесе компания атауының болуы құқық бұзушылықтың дәлелі емес. Қатысушының рөлі мен кейінгі актілерді ескеріңіз." : "Наличие иска или названия компании в деле не доказывает нарушение. Важны ее роль и последующие судебные акты.",
    });
  }
  if (material.kind === "official_notice") {
    const procedure = metadata.procedure && typeof metadata.procedure === "object" && !Array.isArray(metadata.procedure) ? metadata.procedure as Record<string, unknown> : {};
    const rows = [
      ...(typeof procedure.authority === "string" && procedure.authority.trim() ? [{ label: lang === "kz" ? "Орган немесе тапсырыс беруші" : "Орган или заказчик", value: procedure.authority }] : []),
      ...(typeof procedure.procedure === "string" && procedure.procedure.trim() ? [{ label: lang === "kz" ? "Рәсім түрі" : "Вид процедуры", value: procedure.procedure }] : []),
      ...(typeof procedure.projectName === "string" && procedure.projectName.trim() ? [{ label: lang === "kz" ? "Құжаттағы жоба атауы" : "Проектное наименование в документе", value: procedure.projectName }] : []),
      ...(typeof procedure.parcel === "string" && procedure.parcel.trim() ? [{ label: lang === "kz" ? "Жер телімі" : "Участок", value: procedure.parcel }] : []),
      ...(typeof procedure.result === "string" && procedure.result.trim() ? [{ label: t.outcome, value: procedure.result }] : []),
    ];
    if (rows.length) views.push({ title: lang === "kz" ? "Мемлекеттік рәсім" : "Государственная процедура", rows });
  }
  if (["advertisement", "telegram"].includes(material.kind)) {
    const publication = metadata.publication && typeof metadata.publication === "object" && !Array.isArray(metadata.publication) ? metadata.publication as Record<string, unknown> : {};
    const rows = [
      ...(typeof publication.account === "string" && publication.account.trim() ? [{ label: lang === "kz" ? "Арна немесе аккаунт" : "Канал или аккаунт", value: publication.account }] : []),
      ...(typeof publication.externalId === "string" && publication.externalId.trim() ? [{ label: lang === "kz" ? "Сыртқы жазба ID" : "Внешний ID публикации", value: publication.externalId }] : []),
      ...(typeof publication.messageType === "string" && publication.messageType.trim() ? [{ label: t.materialType, value: label(publication.messageType, lang) }] : []),
      ...(typeof publication.firstShownAt === "string" && publication.firstShownAt ? [{ label: lang === "kz" ? "Алғаш көрсетілгені" : "Первый показ в источнике", value: date(publication.firstShownAt, lang) }] : []),
      ...(typeof publication.lastShownAt === "string" && publication.lastShownAt ? [{ label: lang === "kz" ? "Соңғы көрсетілгені" : "Последний показ в источнике", value: date(publication.lastShownAt, lang) }] : []),
      ...(typeof publication.activeObservedAt === "string" && publication.activeObservedAt ? [{ label: lang === "kz" ? "Белсенділігі бақыланған күн" : "Наблюдение активного показа", value: date(publication.activeObservedAt, lang) }] : []),
    ];
    if (rows.length) views.push({ title: lang === "kz" ? "Жарияланым туралы мәліметтер" : "Сведения о публикации", rows });
  }
  return views;
}
