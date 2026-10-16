"use client";

import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import type { TimelineView } from "@saq/ui";
import { Metadata } from "@saq/ui";
import { dictionary, label, type Language } from "../lib/i18n";
import type { ProjectTimelineSource } from "../lib/present";
import { moveIn } from "./motion";

export interface ProjectTimelineItem extends TimelineView { year: string; kind: string; partIds: string[]; links: ProjectTimelineSource[] }
export function ProjectTimeline({ items, parts, lang, reportHref }: { items: ProjectTimelineItem[]; parts: { id: string; name: string }[]; lang: Language; reportHref?: string }) {
  const t = dictionary(lang);
  const [kind, setKind] = useState("");
  const [part, setPart] = useState("");
  const [year, setYear] = useState("");
  const track = useRef<HTMLDivElement>(null);
  const visible = items.filter(item => (!kind || item.kind === kind) && (!part || item.partIds.length === 0 || item.partIds.includes(part)) && (!year || item.year === year));
  const years = [...new Set(items.map(item => item.year))].sort((a, b) => b.localeCompare(a));
  const kinds = [...new Set(items.map(item => item.kind))];
  useEffect(() => {
    const host = track.current;
    if (!host || !("IntersectionObserver" in window) || window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    const rows = host.querySelectorAll("[data-history-row]");
    const observer = new IntersectionObserver(entries => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        moveIn(entry.target, "left");
        observer.unobserve(entry.target);
      }
    }, { threshold: .25 });
    rows.forEach(row => observer.observe(row));
    return () => observer.disconnect();
  }, [items, kind, part, year]);
  return <>
    <div className="history-filters"><label><span className="visually-hidden">{lang === "kz" ? "Оқиға түрі" : "Тип события"}</span><select value={kind} onChange={event => setKind(event.target.value)}><option value="">{lang === "kz" ? "Барлық оқиғалар" : "Все события"}</option>{kinds.map(value => <option value={value} key={value}>{label(value === "official" ? "official_event" : value, lang)}</option>)}</select></label>{!!parts.length && <label><span className="visually-hidden">{t.blocks}</span><select value={part} onChange={event => setPart(event.target.value)}><option value="">{lang === "kz" ? "Барлық блоктар" : "Все блоки"}</option>{parts.map(value => <option value={value.id} key={value.id}>{value.name}</option>)}</select></label>}<label><span className="visually-hidden">{t.period}</span><select value={year} onChange={event => setYear(event.target.value)}><option value="">{lang === "kz" ? "Барлық кезең" : "Весь период"}</option>{years.map(value => <option value={value} key={value}>{value}</option>)}</select></label></div>
    {reportHref && <p className="history-report"><Link href={reportHref}>{lang === "kz" ? "ЖК бойынша есеп" : "Отчёт по ЖК"} →</Link></p>}
    {visible.length ? <div className="history-layout" ref={track}>{[...new Set(visible.map(item => item.year))].sort((a, b) => b.localeCompare(a)).map(value => <section key={value}>
      <h2 className="history-year">{value}</h2>
      {visible.filter(item => item.year === value).map(item => {
        const primary = item.links.find(source => source.quote) ?? item.links[0];
        const others = item.links.filter(source => source !== primary);
        return <article className="history-row" data-history-row id={`event-${item.id}`} key={item.id}>
          <time>{item.date || (item.published ? <><small>{t.publicationDate}</small><br />{item.published}</> : t.notEstablished)}</time>
          <div>
            <h3>{primary ? <Link href={primary.href}>{item.title} →</Link> : item.title}</h3>
            {item.description && item.description.trim() !== item.title.trim() && <p>{item.description}</p>}
            {primary?.quote ? <blockquote className="history-quotation">{primary.quote}</blockquote> : primary && <p className="muted">{lang === "kz" ? "Бұл оқиғаға қысқа дәйексөз жарияланбаған." : "Короткая цитата для этого события не опубликована."}</p>}
            {primary?.publisher && <p className="history-source">{primary.sourceUrl ? <a href={primary.sourceUrl} target="_blank" rel="noreferrer">{primary.publisher} ↗</a> : primary.publisher}</p>}
            {primary?.extractionStatus && <p className="history-status">{t.extraction}: {label(primary.extractionStatus, lang)}. {primary.reportHref ? <Link href={primary.reportHref}>{lang === "kz" ? "Материал бойынша есеп" : "Отчёт по материалу"} →</Link> : <>{lang === "kz" ? "Материал бойынша есеп" : "Отчёт по материалу"}: {label(primary.reportStatus, lang)}.</>}</p>}
            {others.length > 0 && <ul className="history-other-sources">{others.map(source => <li key={source.href}><Link href={source.href}>{source.label} →</Link></li>)}</ul>}
            {(item.observed || item.scope || item.court || item.outcome) && <details className="history-details">
              <summary>{lang === "kz" ? "Оқиға туралы мәліметтер" : "Сведения о событии"}</summary>
              <Metadata rows={[{ label: t.eventDate, value: item.date }, { label: t.publicationDate, value: item.published }, { label: t.fetchedDate, value: item.observed }, { label: t.scope, value: item.scope }].filter(row => row.value)} />
              {item.court && <p className="notice">{item.court}</p>}
              {item.outcome && <p><a href={`#event-${encodeURIComponent(item.outcome)}`} onClick={() => { setKind(""); setPart(""); setYear(""); }}>{t.outcome} →</a></p>}
            </details>}
          </div>
        </article>;
      })}
    </section>)}</div> : <p className="muted" style={{ marginTop: 32 }}>{t.noEntries}</p>}
  </>;
}
