"use client";

import Link from "next/link";
import { useEffect, useRef, useState, type ReactNode } from "react";
import type { Evidence } from "@saq/domain";
import { Metadata } from "@saq/ui";
import { dictionary, type Language } from "../lib/i18n";
import { Icon } from "./document-ui";
import { moveIn } from "./motion";

interface ReaderTerm { label: string; value: string; evidenceIds: string[] }
export function SourceReader({ fragments, fullText, terms, metadata, reportHref, lang }: { fragments: Evidence[]; fullText?: string; terms: ReaderTerm[]; metadata: { label: string; value: string }[]; reportHref?: string; lang: Language }) {
  const t = dictionary(lang);
  const groups = [...new Set(fragments.map(fragment => fragment.page))].sort((a, b) => a === null ? 1 : b === null ? -1 : a - b);
  if (!groups.length && fullText) groups.push(null);
  const [page, setPage] = useState<number | null>(groups[0] ?? null);
  const [zoom, setZoom] = useState(100);
  const [query, setQuery] = useState("");
  const [searching, setSearching] = useState(false);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [tab, setTab] = useState<"analysis" | "metadata">("analysis");
  const paper = useRef<HTMLDivElement>(null);
  const previousPage = useRef(page);
  const selected = fragments.find(fragment => fragment.id === selectedId);
  const visible = fragments.filter(fragment => fragment.page === page);
  const selectedTerms = terms.filter(term => !selectedId || term.evidenceIds.includes(selectedId));
  const pageIndex = groups.indexOf(page);

  useEffect(() => {
    const followHash = () => {
      let id: string;
      try { id = decodeURIComponent(window.location.hash.replace(/^#fragment-/, "")); } catch { return; }
      const fragment = fragments.find(item => item.id === id);
      if (fragment) { setPage(fragment.page); setSelectedId(fragment.id); }
    };
    followHash();
    window.addEventListener("hashchange", followHash);
    return () => window.removeEventListener("hashchange", followHash);
  }, [fragments]);
  useEffect(() => {
    if (previousPage.current !== page) moveIn(paper.current, groups.indexOf(page) < groups.indexOf(previousPage.current) ? "left" : "right");
    previousPage.current = page;
  }, [page]);
  useEffect(() => {
    if (!selectedId) return;
    const target = document.getElementById(`fragment-${selectedId}`);
    target?.scrollIntoView({ block: "nearest", behavior: "instant" });
  }, [page, selectedId]);

  function highlighted(text: string): ReactNode {
    const needle = query.trim();
    if (!needle) return text;
    const lower = text.toLocaleLowerCase("ru");
    const sought = needle.toLocaleLowerCase("ru");
    const parts: ReactNode[] = [];
    let cursor = 0;
    let index = lower.indexOf(sought);
    while (index >= 0) {
      parts.push(text.slice(cursor, index), <mark key={index}>{text.slice(index, index + needle.length)}</mark>);
      cursor = index + needle.length;
      index = lower.indexOf(sought, cursor);
    }
    parts.push(text.slice(cursor));
    return parts;
  }

  return <div className="source-layout">
    <div className="source-reader">
      <aside className="source-pages" aria-label={lang === "kz" ? "Құжат беттері" : "Страницы документа"}><p>{lang === "kz" ? "Беттер" : "Страницы"}</p>{groups.map(number => <button className="source-page-button" key={number ?? "text"} aria-current={page === number ? "page" : undefined} onClick={() => { setPage(number); setSelectedId(null); }}><span className="page-thumbnail" aria-hidden="true">{fragments.filter(fragment => fragment.page === number).map(fragment => fragment.text).join("\n").slice(0, 550) || fullText?.slice(0, 550)}</span><span>{number ?? t.text}</span></button>)}</aside>
      <div className="document-workspace">
        <div className="document-toolbar"><div><button type="button" aria-label={t.previous} disabled={pageIndex <= 0} onClick={() => { setPage(groups[pageIndex - 1] ?? null); setSelectedId(null); }}>‹</button><span>{page === null ? t.text : `${t.page} ${page}`}</span><button type="button" aria-label={t.next} disabled={pageIndex >= groups.length - 1} onClick={() => { setPage(groups[pageIndex + 1] ?? null); setSelectedId(null); }}>›</button></div><div><button aria-label="Уменьшить масштаб" disabled={zoom <= 60} onClick={() => setZoom(zoom - 10)}>−</button><span>{zoom}%</span><button aria-label="Увеличить масштаб" disabled={zoom >= 180} onClick={() => setZoom(zoom + 10)}>+</button><button aria-label={lang === "kz" ? "Мәтіннен іздеу" : "Поиск в документе"} aria-expanded={searching} onClick={() => setSearching(!searching)}><Icon name="search" /></button></div></div>
        {searching && <form className="document-search" onSubmit={event => {
          event.preventDefault();
          const match = fragments.find(fragment => fragment.text.toLocaleLowerCase("ru").includes(query.toLocaleLowerCase("ru")));
          if (match) { setPage(match.page); setSelectedId(match.id); }
        }}><label className="field"><span>{lang === "kz" ? "Құжаттағы сөз" : "Найти в тексте"}</span><input value={query} onChange={event => setQuery(event.target.value)} type="search" /></label><button type="submit" className="text-button">{t.search}</button></form>}
        <div className="document-paper-scroll"><div ref={paper} className="document-paper" style={{ fontSize: `${18 * zoom / 100}px` }}>{visible.length ? visible.map(fragment => <article className={`fragment ${selectedId === fragment.id ? "selected-fragment" : ""}`} id={`fragment-${fragment.id}`} key={fragment.id}><blockquote>{highlighted(fragment.text)}</blockquote><a href={`#fragment-${encodeURIComponent(fragment.id)}`} onClick={() => setSelectedId(fragment.id)}>{fragment.locator}</a></article>) : fullText ? <div className="text-content">{highlighted(fullText)}</div> : <p>{t.noText}</p>}</div></div>
      </div>
    </div>
    <aside className="source-aside"><div className="detail-nav"><button className="text-button" aria-pressed={tab === "analysis"} onClick={() => setTab("analysis")}>{lang === "kz" ? "Талдау" : "Разбор"}</button><button className="text-button" aria-pressed={tab === "metadata"} onClick={() => setTab("metadata")}>{lang === "kz" ? "Деректемелер" : "Реквизиты"}</button></div>
      {tab === "analysis" ? <>{selected && <p className="eyebrow brand-color">{selected.locator}</p>}{selectedTerms.length ? selectedTerms.map((term, index) => <section key={index}><h2>{term.label}</h2><p>{term.value}</p><div className="actions">{term.evidenceIds.map(id => {
        const fragment = fragments.find(item => item.id === id);
        return fragment ? <a key={id} href={`#fragment-${encodeURIComponent(id)}`} onClick={() => { setPage(fragment.page); setSelectedId(id); }}>{fragment.locator} →</a> : null;
      })}</div></section>) : <p className="muted">{t.notEstablished}</p>}{reportHref && <p><Link href={reportHref}>{lang === "kz" ? "Есептегі қорытындыға" : "К выводу в отчёте"} →</Link></p>}<Metadata rows={metadata.slice(0, 3)} /></> : <Metadata rows={metadata} />}
    </aside>
  </div>;
}
