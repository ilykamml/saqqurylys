import Link from "next/link";
import type { ProjectOverview as Overview, ProjectOverviewClaim } from "@saq/analysis-contracts";
import styles from "./project-reading.module.css";
import { date, href } from "../lib/i18n";

export function ProjectOverview({ overview, lang, projectHref, partId, parts }: {
  overview: Overview; lang: "ru" | "kz"; projectHref: string; partId?: string; parts: Array<{ id: string; name: string }>;
}) {
  const sourceKey = (source: ProjectOverviewClaim["sources"][number]) => `${source.materialVersionId}:${source.scope.type}:${source.scope.id}:${source.scope.partIds.join(",")}`;
  const references = [...new Map([...overview.sections.flatMap(section => section.claims), ...overview.contradictions].flatMap(claim => claim.sources).map(source => [sourceKey(source), source])).values()];
  const referenceNumbers = new Map(references.map((source, index) => [sourceKey(source), index + 1]));
  const sourceHref = (source: ProjectOverviewClaim["sources"][number]) => href(`/materials/${encodeURIComponent(source.materialId)}`, lang, { version: source.materialVersionId, from: `${projectHref}#project-overview` });
  const scopeNames = (source: ProjectOverviewClaim["sources"][number]) => source.scope.partIds.map(id => parts.find(part => part.id === id)?.name ?? (lang === "kz" ? "атауы анықталмаған кезек" : "очередь без установленного названия")).join(", ");
  const claims = (items: ProjectOverviewClaim[]) => <ul className={styles.claims}>{items.map((claim, index) => <li key={index}>
    <p>{claim.text}</p>
    <div className={styles.references} aria-label={lang === "kz" ? "Тұжырым дереккөздері" : "Источники утверждения"}>
      {[...new Map(claim.sources.map(source => [sourceKey(source), source])).values()].map(source => <span key={sourceKey(source)}>
        <Link href={sourceHref(source)} title={`${source.title || source.sourceName} — ${source.sourceName}`}>[{referenceNumbers.get(sourceKey(source))}]<span className="visually-hidden"> {source.title || source.sourceName}</span></Link>
        {source.scope.type === "company" && <small>{lang === "kz" ? "компания туралы, ЖК фактісі емес" : "о компании, не факт о ЖК"}</small>}
        {!!source.scope.partIds.length && <small>{lang === "kz" ? "тек" : "только"}: {scopeNames(source)}</small>}
      </span>)}
    </div>
  </li>)}</ul>;
  const sections = overview.sections.map((section, index) => ({ ...section, id: `overview-section-${index + 1}` })).filter(section => section.claims.length);
  return <section className={`panel ${styles.overview}`} id="project-overview">
    <h2>{lang === "kz" ? "Жоба туралы жинақталған мәлімет" : "Сводные сведения о проекте"}</h2>
    <p className="muted">{lang === "kz" ? "Сақталған материалдар бойынша дайындалған" : "Подготовлено по сохранённым материалам"} — {date(overview.generatedAt, lang)}.</p>
    {partId && <p className="notice">{lang === "kz" ? "Бұл барлық жоба бойынша жинақталған мәлімет. Жекелеген кезектерге қатысты шектеулер дереккөздердің жанында көрсетілген." : "Это сводка по всему ЖК, не только выбранной очереди. Ограничения отдельных очередей указаны рядом с источниками."}</p>}
    <nav className={styles.contents} aria-label={lang === "kz" ? "Шолу мазмұны" : "Содержание сводки"}>
      {sections.map(section => <a key={section.id} href={`#${section.id}`}>{section.title}</a>)}
      {!!overview.contradictions.length && <a href="#overview-contradictions">{lang === "kz" ? "Айырмашылықтар" : "Расхождения"}</a>}
      {!!overview.unknowns.length && <a href="#overview-unknowns">{lang === "kz" ? "Не анықталмаған" : "Что не установлено"}</a>}
      {!!references.length && <a href="#overview-references">{lang === "kz" ? "Дереккөздер" : "Источники"} ({references.length})</a>}
      {!!overview.gaps.length && <a href="#overview-gaps">{lang === "kz" ? "Қамту шектеулері" : "Ограничения охвата"}</a>}
    </nav>
    <p className={`muted ${styles.referenceHelp}`}>{lang === "kz" ? "Нөмірленген сілтемелер дереккөздің нақты сақталған нұсқасын ашады. Толық атаулар мен қолданылу аясы дереккөздер тізімінде берілген." : "Номер ссылки открывает точную сохранённую версию источника. Полные названия и область применимости — в списке источников."}</p>
    {sections.map(section => <section id={section.id} key={section.id} className={styles.section}><h3>{section.title}</h3>{claims(section.claims)}</section>)}
    {!!overview.contradictions.length && <section id="overview-contradictions" className={styles.section}><h3>{lang === "kz" ? "Дереккөздердегі айырмашылықтар" : "Расхождения в источниках"}</h3>{claims(overview.contradictions)}</section>}
    {!!overview.unknowns.length && <section id="overview-unknowns" className={styles.section}><h3>{lang === "kz" ? "Не анықталмаған" : "Что не установлено"}</h3><ul>{[...new Set(overview.unknowns)].map(item => <li key={item}>{item}</li>)}</ul></section>}
    {!!references.length && <details id="overview-references" className={styles.sourceRegister}>
      <summary>{lang === "kz" ? "Нақты дереккөздер мен қолданылу аясы" : "Точные источники и область применимости"} ({references.length})</summary>
      <ol>{references.map(source => <li key={sourceKey(source)}>
        <Link href={sourceHref(source)}>{source.title || source.sourceName}</Link>
        <p className="muted">{source.sourceName}{source.attribution && <> — {source.attribution}</>}</p>
        {source.scope.type === "company" && <p className="muted">{lang === "kz" ? "Компания туралы мәлімет, ЖК фактісі емес" : "Сведения о компании, не факт о ЖК"}</p>}
        {!!source.scope.partIds.length && <p className="muted">{lang === "kz" ? "Тек осы кезектерге қатысты" : "Только для очередей"}: {scopeNames(source)}</p>}
        <small className="muted">{lang === "kz" ? "Сақталған нұсқа" : "Сохранённая версия"}: {source.materialVersionId}</small>
      </li>)}</ol>
    </details>}
    {!!overview.gaps.length && <details id="overview-gaps" className={styles.sourceRegister}><summary>{lang === "kz" ? "Материалдарды қамту шектеулері" : "Ограничения охвата материалов"} ({overview.gaps.length})</summary><ul>{overview.gaps.map(item => <li key={item}>{item}</li>)}</ul></details>}
  </section>;
}
