import Link from "next/link";
import type { ProjectOverview as Overview, ProjectOverviewClaim } from "@saq/analysis-contracts";
import { date, href } from "../lib/i18n";

export function ProjectOverview({ overview, lang, projectHref, partId, parts }: {
  overview: Overview; lang: "ru" | "kz"; projectHref: string; partId?: string; parts: Array<{ id: string; name: string }>;
}) {
  const sources = (claim: ProjectOverviewClaim) => {
    const unique = [...new Map(claim.sources.map(source => [`${source.materialVersionId}:${source.scope.type}:${source.scope.id}:${source.scope.partIds.join(",")}`, source])).values()];
    return <ul className="muted">{unique.map(source => <li key={`${source.materialVersionId}:${source.scope.type}:${source.scope.id}:${source.scope.partIds.join(",")}`}>
      <Link href={href(`/materials/${encodeURIComponent(source.materialId)}`, lang, { version: source.materialVersionId, from: projectHref })}>{source.title || source.sourceName}</Link>
      {source.attribution && <> — {source.attribution}</>}
      {source.scope.type === "company" && <> — {lang === "kz" ? "компания туралы мәлімет, ЖК фактісі емес" : "сведения о компании, не факт о ЖК"}</>}
      {source.scope.partIds.length > 0 && <> — {lang === "kz" ? "тек осы кезектерге қатысты" : "только для очередей"}: {source.scope.partIds.map(id => parts.find(part => part.id === id)?.name ?? (lang === "kz" ? "атауы анықталмаған кезек" : "очередь без установленного названия")).join(", ")}</>}
    </li>)}</ul>;
  };
  return <section className="panel" id="project-overview">
    <h2>{lang === "kz" ? "Жоба туралы жинақталған мәлімет" : "Сводные сведения о проекте"}</h2>
    <p className="muted">{lang === "kz" ? "Сақталған материалдар бойынша дайындалған" : "Подготовлено по сохранённым материалам"} — {date(overview.generatedAt, lang)}.</p>
    {partId && <p className="notice">{lang === "kz" ? "Бұл барлық жоба бойынша жинақталған мәлімет. Жекелеген кезектерге қатысты шектеулер дереккөздердің жанында көрсетілген." : "Это сводка по всему ЖК, не только выбранной очереди. Ограничения отдельных очередей указаны рядом с источниками."}</p>}
    {overview.sections.map((section, index) => {
      const claims = section.claims;
      return claims.length > 0 && <section key={index}><h3>{section.title}</h3>{claims.map((claim, claimIndex) => <div key={claimIndex}><p>{claim.text}</p>{sources(claim)}</div>)}</section>;
    })}
    {overview.contradictions.length > 0 && <section><h3>{lang === "kz" ? "Дереккөздердегі айырмашылықтар" : "Расхождения в источниках"}</h3>{overview.contradictions.map((claim, index) => <div key={index}><p>{claim.text}</p>{sources(claim)}</div>)}</section>}
    {overview.unknowns.length > 0 && <section><h3>{lang === "kz" ? "Не анықталмаған" : "Что не установлено"}</h3><ul>{[...new Set(overview.unknowns)].map(item => <li key={item}>{item}</li>)}</ul></section>}
    {overview.gaps.length > 0 && <details className="map-geometry-details"><summary>{lang === "kz" ? "Материалдарды қамту шектеулері" : "Ограничения охвата материалов"} ({overview.gaps.length})</summary><ul>{overview.gaps.map(item => <li key={item}>{item}</li>)}</ul></details>}
  </section>;
}
