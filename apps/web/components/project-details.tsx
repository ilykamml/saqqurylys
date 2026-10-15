import type { Deadline, LegalBasis, Project } from "@saq/domain";
import { Badge, EvidenceList, Metadata, Panel, type EvidenceView } from "@saq/ui";
import { dictionary, href, label, type Language } from "../lib/i18n";
import { sourcedDate } from "../lib/present";

export function Deadlines({ items, evidence, lang, prefix }: { items: Deadline[]; evidence: EvidenceView[]; lang: Language; prefix: string }) {
  const t = dictionary(lang);
  return items.length ? <ul className="deadline-list">{items.map(item => <li key={item.id} id={`${prefix}-${item.id}`}><strong>{label(`deadline:${item.kind}`, lang)}:</strong> {sourcedDate(item.date, lang)}{item.partIds.length > 0 && <p>{t.scope}: {item.partIds.join(", ")}</p>}{item.supersedesId && <p>{t.changes}: <a href={`#${prefix}-${item.supersedesId}`}>{item.supersedesId}</a></p>}<EvidenceList items={evidence.filter(fragment => item.evidenceIds.includes(fragment.id))} title={t.evidence} /></li>)}</ul> : <p>{t.notEstablished}</p>;
}
export function Bases({ items, evidence, lang }: { items: LegalBasis[]; evidence: EvidenceView[]; lang: Language }) {
  const t = dictionary(lang);
  return items.length ? <div>{items.map(item => <article key={item.id}><h3>{item.title}</h3><Badge>{label(item.kind, lang)} — {label(item.status, lang)}</Badge><p>{item.explanation}</p><Metadata rows={[{ label: t.scope, value: item.partIds.length ? item.partIds.join(", ") : t.project }, { label: t.period, value: `${item.validFrom ?? t.notEstablished} — ${item.validTo ?? t.notEstablished}` }]} />{item.materialId && <a href={href(`/materials/${encodeURIComponent(item.materialId)}`, lang)}>{t.material}</a>}<EvidenceList items={evidence.filter(fragment => item.evidenceIds.includes(fragment.id))} title={t.evidence} /></article>)}</div> : <p>{t.notEstablished}</p>;
}
export function ProjectDetails({ project, evidence, lang }: { project: Project; evidence: EvidenceView[]; lang: Language }) {
  const t = dictionary(lang);
  return <>
    <Panel title={t.participants}>{project.participants.length ? project.participants.map(participant => <article key={participant.id}>
      <h3>{participant.legalEntityName}</h3>
      <Metadata rows={[
        { label: t.bin, value: participant.bin }, { label: t.role, value: label(participant.role, lang) },
        { label: t.scope, value: participant.partIds.length ? participant.partIds.map(id => project.parts.find(part => part.id === id)?.name ?? id).join(", ") : t.project },
        { label: t.period, value: `${participant.validFrom ?? t.notEstablished} — ${participant.validTo ?? t.notEstablished}` },
        { label: t.attribution, value: participant.basis },
        { label: t.state, value: label(participant.confirmed ? "confirmed" : "unverified", lang) },
      ]} />
      <EvidenceList items={evidence.filter(item => participant.evidenceIds.includes(item.id))} title={t.evidence} />
    </article>) : <p>{t.notEstablished}</p>}</Panel>
    <Panel title={t.blocks}>{project.parts.length ? project.parts.map(part => <article className="panel" id={`part-${part.id}`} key={part.id}>
      <h3>{part.name}</h3><p className="muted">ID: {part.id}</p><Badge>{label(part.stage, lang)}</Badge>
      <h4>{t.basis}</h4><Bases items={part.bases} evidence={evidence} lang={lang} />
      <h4>{t.dates}</h4><Deadlines items={part.deadlines} evidence={evidence} lang={lang} prefix={`part-${part.id}-deadline`} />
    </article>) : <p>{t.notEstablished}</p>}</Panel>
    <Panel title={t.basis}><Bases items={project.bases} evidence={evidence} lang={lang} /></Panel>
    <Panel title={t.dates}><Deadlines items={project.deadlines} evidence={evidence} lang={lang} prefix="project-deadline" /></Panel>
  </>;
}
