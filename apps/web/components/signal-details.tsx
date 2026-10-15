import type { Material, Signal, SignalVersion } from "@saq/domain";
import { Badge, EvidenceList, Metadata, Panel, type EvidenceView } from "@saq/ui";
import { date, dictionary, href, label, type Language } from "../lib/i18n";

export function SignalDetails({ signal, version, materials, lang }: { signal: Signal; version: SignalVersion; materials: Material[]; lang: Language }) {
  const t = dictionary(lang);
  const decisions = signal.decisions.filter(decision => decision.signalVersionId === version.id);
  const latestDecision = decisions.at(-1);
  const status = latestDecision ? latestDecision.action === "confirm" ? "confirmed" : "returned" : "new";
  const evidence: EvidenceView[] = version.evidence.filter(fragment => fragment.public).map(fragment => {
    const material = materials.find(item => item.id === fragment.materialId);
    const materialVersion = material?.versions.find(item => item.sourceVersionId === fragment.sourceVersionId);
    return {
      id: fragment.id, quote: fragment.text, title: material?.title ?? fragment.materialId,
      locator: `${fragment.page ? `${t.page} ${fragment.page}, ` : ""}${fragment.locator}`,
      version: `${fragment.sourceVersionId} — ${fragment.extractionVersion}`,
      href: `${href(`/materials/${encodeURIComponent(fragment.materialId)}`, lang, { version: materialVersion?.id ?? fragment.sourceVersionId })}#fragment-${encodeURIComponent(fragment.id)}`,
    };
  });
  return <>
    <h1>{t.signalTitle}: {signal.projectName}</h1>
    {signal.synthetic && <Badge tone="demo">{t.synthetic}</Badge>}
    <Panel title={t.selectedVersion}>
      <div className="badge-row">{version.risk.score === 0 && version.risk.unknownCount >= 6 ? <Badge>{lang === "kz" ? "Мәлімет жеткіліксіз" : "Недостаточно данных"}</Badge> : <Badge tone={version.risk.zone}>{version.risk.score} — {label(version.risk.zone, lang)}</Badge>}<Badge>{label(status, lang)}</Badge></div>
      <Metadata rows={[
        { label: t.version, value: `${version.version} — ${version.id}` },
        { label: t.prepared, value: date(version.createdAt, lang) },
        { label: t.scope, value: version.risk.scope.partIds.join(", ") || t.project },
        { label: t.unknowns, value: version.risk.unknownCount },
        { label: lang === "kz" ? "Ереже нұсқасы" : "Версия правил", value: version.risk.rulesVersion },
      ]} />
      <p><a href={href(`/projects/${encodeURIComponent(version.risk.scope.projectId)}`, lang)}>{signal.projectName}</a></p>
      {version.reportVersionId && <p><a href={href(`/reports/${encodeURIComponent(version.reportVersionId)}`, lang)}>{t.report}: {version.reportVersionId}</a></p>}
      <p>{t.factorHint}</p>
    </Panel>
    <Panel title={t.factors}>{version.risk.factors.map(factor => <article className="finding" key={factor.code}>
      <h3>{factor.code} — {factor.weight}</h3>
      <Badge>{label(factor.state, lang)}</Badge>
      <p>{factor.explanation}</p>
      <EvidenceList items={evidence.filter(fragment => factor.evidenceIds.includes(fragment.id))} title={t.evidence} />
    </article>)}</Panel>
    <Panel title={t.evidence}>
      <EvidenceList items={evidence} title={t.evidence} />
      {version.evidence.length !== evidence.length && <p className="notice">{t.originalRestricted}</p>}
    </Panel>
    <Panel title={t.reviewHistory}>{decisions.length ? decisions.map(decision => <article key={decision.id}>
      <h3>{decision.action === "confirm" ? t.confirm : t.return}</h3>
      <Metadata rows={[{ label: t.actor, value: decision.actorId }, { label: t.role, value: decision.actorRole === "admin" ? t.admin : t.analyst }, { label: t.time, value: date(decision.createdAt, lang) }, { label: t.version, value: decision.signalVersionId }]} />
      <p>{decision.reason}</p>
    </article>) : <p>{t.noEntries}</p>}</Panel>
    <p className="notice">{t.signalDisclaimer}</p>
  </>;
}
