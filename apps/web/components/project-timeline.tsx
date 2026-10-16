"use client";

import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import type { TimelineView } from "@saq/ui";
import { Metadata } from "@saq/ui";
import { dictionary, label, type Language } from "../lib/i18n";
import { Icon } from "./document-ui";
import { moveIn } from "./motion";

export interface ProjectTimelineItem extends TimelineView { year: string; kind: string; partIds: string[] }
export function ProjectTimeline({ items, parts, lang, reportHref }: { items: ProjectTimelineItem[]; parts: { id: string; name: string }[]; lang: Language; reportHref?: string }) {
  const t = dictionary(lang);
  const [kind, setKind] = useState("");
  const [part, setPart] = useState("");
  const [year, setYear] = useState("");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const aside = useRef<HTMLElement>(null);
  const track = useRef<HTMLDivElement>(null);
  const visible = items.filter(item => (!kind || item.kind === kind) && (!part || item.partIds.length === 0 || item.partIds.includes(part)) && (!year || item.year === year));
  const selected = visible.find(item => item.id === selectedId) ?? visible[0];
  const years = [...new Set(items.map(item => item.year))].sort((a, b) => b.localeCompare(a));
  const kinds = [...new Set(items.map(item => item.kind))];
  useEffect(() => {
    let id: string;
    try { id = decodeURIComponent(window.location.hash.replace(/^#event-/, "")); } catch { return; }
    if (items.some(item => item.id === id)) setSelectedId(id);
  }, [items]);
  useEffect(() => { moveIn(aside.current, "right"); }, [selected?.id]);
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
    {visible.length ? <div className="history-layout"><div ref={track}>{[...new Set(visible.map(item => item.year))].sort((a, b) => b.localeCompare(a)).map(value => <section key={value}><h2 className="history-year">{value}</h2>{visible.filter(item => item.year === value).map(item => <article className="history-row" data-history-row data-selected={selected?.id === item.id} id={`event-${item.id}`} key={item.id}><time>{item.date || (item.published ? <><small>{t.publicationDate}</small><br />{item.published}</> : t.notEstablished)}</time><div><button type="button" className="history-event-button" aria-expanded={selected?.id === item.id} aria-controls="selected-history-event" onClick={() => { setSelectedId(item.id); window.history.replaceState(null, "", `#event-${encodeURIComponent(item.id)}`); }}>{item.title}</button>{item.description && item.description.trim() !== item.title.trim() && <p>{item.description}</p>}{item.links.map(link => <p key={link.href}><Link href={link.href}>{link.label} →</Link></p>)}</div></article>)}</section>)}</div>
      {selected && <aside ref={aside} className="selected-event" id="selected-history-event"><p className="eyebrow brand-color">{label(selected.kind === "official" ? "official_event" : selected.kind, lang)}</p><h2>{selected.title}</h2>{selected.description && selected.description.trim() !== selected.title.trim() && <p>{selected.description}</p>}<Metadata rows={[{ label: t.eventDate, value: selected.date }, { label: t.publicationDate, value: selected.published }, { label: t.fetchedDate, value: selected.observed }, ...(selected.scope ? [{ label: t.scope, value: selected.scope }] : [])].filter(row => row.value)} />{selected.court && <p className="notice">{selected.court}</p>}{selected.outcome && <p><a href={`#event-${encodeURIComponent(selected.outcome)}`} onClick={() => setSelectedId(selected.outcome)}>{t.outcome} →</a></p>}{!!selected.links.length && <><h3>{t.sources}</h3>{selected.links.map(link => <Link className="source-row" key={link.href} href={link.href}><Icon name="document" /><div><strong>{link.label}</strong></div><Icon name="arrow" size={16} /></Link>)}</>}{reportHref && <p style={{ marginTop: 24 }}><Link href={reportHref}>{t.report} →</Link></p>}</aside>}
    </div> : <p className="muted" style={{ marginTop: 32 }}>{t.noEntries}</p>}
  </>;
}
