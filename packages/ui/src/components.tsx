import type { ReactNode } from "react";
import type { Geometry } from "@saq/domain";

export interface EvidenceView {
  id: string; quote: string; href: string; title: string; locator: string; version: string;
  publisher?: string; sourceUrl?: string; authors?: string[];
}
export interface TimelineView {
  id: string; title: string; description: string; date: string; published: string; observed: string;
  scope: string; outcome: string | null; court: string | null; links: { href: string; label: string }[];
}
export interface FindingView {
  id: string; kind: string; text: string; explanation: string; scope: string; date: string;
  evidence: EvidenceView[]; laws: { label: string; quote: string; href?: string }[];
}
export interface ReportView {
  summary: string; findings: FindingView[]; strengths: string[]; concerns: string[]; unknowns: string[]; contradictions: string[]; changes: string[];
  timeline: TimelineView[]; coverage: { period: string; checkedAt: string; earliest: string; sources: string[]; gaps: string[] };
}

export function Badge({ children, tone = "neutral" }: { children: ReactNode; tone?: string }) {
  return <span className={`badge badge-${["green", "yellow", "red", "neutral", "demo"].includes(tone) ? tone : "neutral"}`}>{children}</span>;
}
export function Panel({ title, children, id, className = "" }: { title?: string; children: ReactNode; id?: string; className?: string }) {
  return <section id={id} className={`panel ${className}`}>{title && <h2>{title}</h2>}{children}</section>;
}
export function EmptyState({ title, children }: { title: string; children?: ReactNode }) {
  return <div className="empty-state" role="status"><h2>{title}</h2>{children && <p>{children}</p>}</div>;
}
export function Field({ label, children, hint }: { label: string; children: ReactNode; hint?: string }) {
  return <label className="field"><span>{label}</span>{children}{hint && <small>{hint}</small>}</label>;
}
export function Metadata({ rows }: { rows: { label: string; value: ReactNode }[] }) {
  return <dl className="metadata">{rows.map((row, index) => <div key={`${row.label}-${index}`}><dt>{row.label}</dt><dd>{row.value}</dd></div>)}</dl>;
}
export function EvidenceList({ items, title }: { items: EvidenceView[]; title: string }) {
  const sources = new Set<string>();
  const visible = items.filter(item => {
    if (item.quote) return true;
    const key = JSON.stringify([item.href.split("#")[0], item.title, item.version, item.locator, item.sourceUrl, item.publisher, item.authors]);
    if (sources.has(key)) return false;
    sources.add(key);
    return true;
  });
  return <div className="evidence-list" aria-label={title}>{visible.map((item, index) => <figure className="evidence" key={`${item.id}-${index}`}>{item.quote && <blockquote>{item.quote}</blockquote>}<figcaption><a href={item.href}>{item.title}</a>{item.sourceUrl && <a href={item.sourceUrl} target="_blank" rel="noreferrer">{item.publisher ?? item.sourceUrl} ↗</a>}{!!item.authors?.length && <span>{item.authors.join(", ")}</span>}<span>{item.locator}</span><small>{item.version}</small></figcaption></figure>)}</div>;
}
export function Timeline({ items, labels, idPrefix = "event" }: { items: TimelineView[]; labels: Record<string, string>; idPrefix?: string }) {
  return items.length ? <ol className="timeline">{items.map(item => <li key={item.id} id={`${idPrefix}-${item.id}`}>{item.date && <p className="eyebrow">{item.date}</p>}<h3>{item.title}</h3>{item.description && item.description.trim() !== item.title.trim() && <p>{item.description}</p>}{item.scope && <p><strong>{labels.scope}:</strong> {item.scope}</p>}{item.court && <p className="notice">{item.court}</p>}{item.outcome && <p><strong>{labels.outcome}:</strong> <a href={`#${idPrefix}-${item.outcome}`}>{item.outcome}</a></p>}{(item.published || item.observed) && <dl className="inline-meta">{item.published && <div><dt>{labels.publicationDate}</dt><dd>{item.published}</dd></div>}{item.observed && <div><dt>{labels.fetchedDate}</dt><dd>{item.observed}</dd></div>}</dl>}{item.links.length > 0 && <ul className="link-list">{item.links.map(link => <li key={link.href}><a href={link.href}>{link.label}</a></li>)}</ul>}</li>)}</ol> : <p>{labels.noHistory}</p>;
}
export function ReportSections({ report, labels }: { report: ReportView; labels: Record<string, string> }) {
  const groups = [
    { title: labels.strengths, values: report.strengths, tone: "positive" },
    { title: labels.concerns, values: report.concerns, tone: "attention" },
    { title: labels.unknowns, values: report.unknowns, tone: "unknown" },
    { title: labels.contradictions, values: report.contradictions, tone: "attention" },
    { title: labels.changes, values: report.changes, tone: "neutral" },
  ];
  return <>
    <Panel title={labels.summary}><p className="report-summary">{report.summary}</p></Panel>
    <div className="summary-grid">{groups.map(group => <Panel key={group.title} title={group.title} className={`summary-${group.tone}`}>{group.values.length ? <ul>{group.values.map((text, index) => <li key={index}>{text}</li>)}</ul> : <p>{labels.noEntries}</p>}</Panel>)}</div>
    <Panel title={labels.details}>{report.findings.length ? report.findings.map(finding => <article className="finding" id={`finding-${finding.id}`} key={finding.id}><Badge>{finding.kind}</Badge><h3>{finding.text}</h3><p>{finding.explanation}</p><Metadata rows={[{ label: labels.scope, value: finding.scope }, { label: labels.eventDate, value: finding.date }]} /><EvidenceList items={finding.evidence} title={labels.evidence} />{finding.laws.map((law, index) => <aside className="law" key={index}><strong>{labels.applicableLaw}: </strong>{law.href ? <a href={law.href}>{law.label}</a> : law.label}<blockquote>{law.quote}</blockquote></aside>)}</article>) : <p>{labels.noEntries}</p>}</Panel>
    <Panel title={labels.timeline}><Timeline items={report.timeline} labels={labels} idPrefix="report-event" /></Panel>
    <Panel title={labels.coverage}><Metadata rows={[{ label: labels.period, value: report.coverage.period }, { label: labels.lastCheck, value: report.coverage.checkedAt }, { label: labels.eventDate, value: report.coverage.earliest }]} /><ul>{report.coverage.sources.map(source => <li key={source}>{source}</li>)}</ul><ul>{report.coverage.gaps.map((gap, index) => <li key={index}>{gap}</li>)}</ul></Panel>
  </>;
}
export type MapGeometryView = Pick<Geometry, "id" | "kind" | "geojson" | "accuracy" | "method" | "sourceId" | "relation">;
export interface MapItemView { id: string; name: string; geometries: MapGeometryView[] }
export interface CatalogueItemView {
  id: string; name: string; href: string; address: string; company: string; companyHref: string | null;
  stage: string; score: number | null; zone: string | null; zoneLabel: string; unknownCount: number;
  highlights: string[]; reportDate: string; updateStatus: string; synthetic: boolean; hasCoordinates: boolean;
}
export function CatalogueCard({ item, labels, selectable = false, selected = false }: { item: CatalogueItemView; labels: Record<string, string>; selectable?: boolean; selected?: boolean }) {
  return <article className="catalogue-card"><div className="card-heading"><h2><a href={item.href}>{item.name}</a></h2>{item.synthetic && <Badge tone="demo">{labels.synthetic}</Badge>}</div><p>{item.address}</p><p>{item.companyHref ? <a href={item.companyHref}>{item.company}</a> : item.company}</p><div className="badge-row"><Badge>{item.stage}</Badge><Badge tone={item.zone ?? "neutral"}>{labels.score}: {item.score ?? labels.notEstablished}{item.zone && ` — ${item.zoneLabel}`}</Badge></div><p>{labels.unknowns}: {item.unknownCount}</p><ul>{item.highlights.slice(0, 3).map((item, index) => <li key={index}>{item}</li>)}</ul><p className="muted">{labels.report}: {item.reportDate} — {item.updateStatus}</p>{!item.hasCoordinates && <p className="muted">{labels.noCoordinates}</p>}{selectable && <label className="check"><input type="checkbox" name="ids" value={item.id} defaultChecked={selected} />{labels.compare}</label>}</article>;
}
export interface ComparisonRow { label: string; cells: { text: string; links?: { href: string; label: string }[] }[] }
export function ComparisonTable({ headings, rows, labels }: { headings: { name: string; href: string }[]; rows: ComparisonRow[]; labels: Record<string, string> }) {
  return <div className="table-scroll"><table className="comparison-table"><thead><tr><th scope="col" aria-label={labels.findings} />{headings.map(heading => <th scope="col" key={heading.href}><a href={heading.href}>{heading.name}</a></th>)}</tr></thead><tbody>{rows.map(row => <tr key={row.label}><th scope="row">{row.label}</th>{row.cells.map((cell, index) => <td key={index}><p className="preserve-lines">{cell.text}</p>{cell.links?.map(link => <p key={link.href}><a href={link.href}>{link.label}</a></p>)}</td>)}</tr>)}</tbody></table></div>;
}
export function AdminForm({ action, csrf, returnTo, lang, children, submitLabel, className = "", endpoint = "/api/admin" }: { action: string; csrf: string; returnTo: string; lang: string; children: ReactNode; submitLabel?: string; className?: string; endpoint?: string }) {
  return <form method="post" action={`${endpoint}/${action}`} encType="multipart/form-data" className={`admin-form ${className}`}><input type="hidden" name="csrf" value={csrf} /><input type="hidden" name="returnTo" value={returnTo} /><input type="hidden" name="lang" value={lang} />{children}{submitLabel && <button type="submit">{submitLabel}</button>}</form>;
}
