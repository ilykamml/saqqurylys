import "server-only";
import { getMaterial, getMaterialsForReport, getReport } from "@saq/db";
import type { Geometry, Material, ProjectSummary, ReportVersion, SourcedDate, TimelineEvent } from "@saq/domain";
import type { CatalogueItemView, EvidenceView, MapGeometryView, ReportView, TimelineView } from "@saq/ui";
import { date, dictionary, href, label, type Language } from "./i18n";

export function externalUrl(value: string | null | undefined): string | null {
  if (!value) return null;
  try { const url = new URL(value); return ["http:", "https:"].includes(url.protocol) && !url.username && !url.password ? url.href : null; }
  catch { return null; }
}
export function sourcedDate(value: SourcedDate | null | undefined, lang: Language): string {
  if (!value) return dictionary(lang).notEstablished;
  const formatted = value.end ? `${date(value.value, lang)} — ${date(value.end, lang)}` : date(value.value, lang);
  return value.provenance ? `${formatted} (${value.provenance})` : formatted;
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
export function evidenceViews(materials: Material[], lang: Language, reportId?: string): EvidenceView[] {
  return materials.flatMap(material => material.rights === "public" ? material.versions.flatMap(version => version.fragments.filter(fragment => fragment.public).map(fragment => ({
    id: fragment.id, quote: fragment.text, title: material.title, locator: `${fragment.page ? `${dictionary(lang).page} ${fragment.page}, ` : ""}${fragment.locator}`, version: `${dictionary(lang).version} ${version.version} — ${version.extractionVersion} — ${version.sourceVersionId}`,
    href: `${href(`/materials/${encodeURIComponent(material.id)}`, lang, { version: version.id, ...(reportId ? { report: reportId } : {}) })}#fragment-${encodeURIComponent(fragment.id)}`,
  }))) : []);
}
export function timelineViews(events: TimelineEvent[], lang: Language): TimelineView[] {
  const t = dictionary(lang);
  return events.map(event => ({ id: event.id, title: event.title, description: event.description, date: sourcedDate(event.eventDate, lang), provenance: event.eventDate.provenance, published: date(event.publishedAt, lang), observed: date(event.observedAt, lang), status: label(event.status, lang), scope: event.partIds.join(", "), outcome: events.find(other => other.resolvesEventId === event.id)?.id ?? null,
    court: event.court ? [event.court.caseNumber, label(event.court.role, lang), event.court.instance, event.court.subject, `${t.outcome}: ${event.court.outcome ?? t.notEstablished}`, `${t.state}: ${event.court.effective === null ? t.notEstablished : label(event.court.effective ? "effective" : "not_effective", lang)}`].join("\n") : null,
    links: event.materialIds.map(id => ({ href: href(`/materials/${encodeURIComponent(id)}`, lang), label: `${t.material}: ${id}` })),
  }));
}
export function reportView(report: ReportVersion, materials: Material[], lang: Language): ReportView {
  const evidence = evidenceViews(materials, lang, report.id);
  return {
    summary: report.body.summary, strengths: report.body.strengths, concerns: report.body.concerns, unknowns: report.body.unknowns, contradictions: report.body.contradictions, changes: report.body.changes_since_previous,
    findings: report.body.findings.map(finding => ({ id: finding.id, kind: label(finding.kind, lang), text: finding.text, explanation: finding.explanation, scope: finding.partIds.length ? finding.partIds.join(", ") : `${finding.subject.type}: ${finding.subject.id}`, date: sourcedDate(finding.eventDate, lang), evidence: finding.evidenceIds.flatMap(id => evidence.filter(item => item.id === id)), laws: finding.lawReferences.map(law => {
      const material = materials.find(item => item.versions.some(version => version.id === law.lawVersionId || version.sourceVersionId === law.lawVersionId));
      const version = material?.versions.find(item => item.id === law.lawVersionId || item.sourceVersionId === law.lawVersionId);
      return { label: `${law.lawVersionId}, ${law.locator}`, quote: law.quote, href: material && version ? href(`/materials/${encodeURIComponent(material.id)}`, lang, { version: version.id }) : href(`/laws/${encodeURIComponent(law.chunkId ?? law.lawVersionId)}`, lang) };
    }) })),
    timeline: timelineViews(report.body.timeline, lang), coverage: { period: report.body.coverage.period, checkedAt: date(report.body.coverage.checkedAt, lang), earliest: date(report.body.coverage.earliestEventAt, lang), sources: report.body.coverage.checkedSources, gaps: report.body.coverage.gaps },
  };
}
export async function materialReport(material: Material, sourceVersionId: string): Promise<ReportVersion | null> {
  const selected = material.versions.find(version => version.sourceVersionId === sourceVersionId);
  if (!selected) return null;
  const newerVersions = material.versions.filter(version => version.version > selected.version).map(version => version.sourceVersionId);
  const matches = (report: ReportVersion | null): report is ReportVersion => report !== null && report.inputVersionIds.includes(sourceVersionId) && !newerVersions.some(id => report.inputVersionIds.includes(id));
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
    views.push({
      title: lang === "kz" ? "Мемлекеттік рәсім" : "Государственная процедура",
      rows: [
        { label: lang === "kz" ? "Орган немесе тапсырыс беруші" : "Орган или заказчик", value: field(procedure, "authority") },
        { label: lang === "kz" ? "Рәсім түрі" : "Вид процедуры", value: field(procedure, "procedure") },
        { label: lang === "kz" ? "Құжаттағы жоба атауы" : "Проектное наименование в документе", value: field(procedure, "projectName") },
        { label: lang === "kz" ? "Жер телімі" : "Участок", value: field(procedure, "parcel") },
        { label: t.outcome, value: field(procedure, "result") },
      ],
    });
  }
  if (["advertisement", "telegram"].includes(material.kind)) {
    const publication = metadata.publication && typeof metadata.publication === "object" && !Array.isArray(metadata.publication) ? metadata.publication as Record<string, unknown> : {};
    views.push({
      title: lang === "kz" ? "Жарияланым туралы мәліметтер" : "Сведения о публикации",
      rows: [
        { label: lang === "kz" ? "Арна немесе аккаунт" : "Канал или аккаунт", value: field(publication, "account") },
        { label: lang === "kz" ? "Сыртқы жазба ID" : "Внешний ID публикации", value: field(publication, "externalId") },
        { label: t.materialType, value: label(field(publication, "messageType"), lang) },
        { label: lang === "kz" ? "Алғаш көрсетілгені" : "Первый показ в источнике", value: date(typeof publication.firstShownAt === "string" ? publication.firstShownAt : null, lang) },
        { label: lang === "kz" ? "Соңғы көрсетілгені" : "Последний показ в источнике", value: date(typeof publication.lastShownAt === "string" ? publication.lastShownAt : null, lang) },
        { label: lang === "kz" ? "Белсенділігі бақыланған күн" : "Наблюдение активного показа", value: date(typeof publication.activeObservedAt === "string" ? publication.activeObservedAt : null, lang) },
      ],
    });
  }
  return views;
}
