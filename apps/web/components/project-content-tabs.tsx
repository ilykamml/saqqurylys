"use client";

import Link from "next/link";
import { useEffect, useRef, useState, type KeyboardEvent, type MouseEvent, type ReactNode } from "react";
import type { Language } from "../lib/i18n";

type ProjectTabId = "overview" | "documents" | "construction" | "history" | "company" | "neighborhood";
type ProjectTab = { id: ProjectTabId; label: string; content: ReactNode };

function hashTab(hash: string): ProjectTabId | undefined {
  if (hash === "#report" || hash.startsWith("#finding-")) return "overview";
  if (hash === "#documents" || hash === "#sources") return "documents";
  if (hash === "#construction" || hash.startsWith("#project-deadline-")) return "construction";
  if (hash === "#history" || hash.startsWith("#event-")) return "history";
  if (hash === "#participants" || hash === "#company" || hash.startsWith("#part-")) return "company";
  if (hash === "#location" || hash === "#neighborhood") return "neighborhood";
}

function queryWithoutTab(url: URL): string {
  const query = new URLSearchParams(url.search);
  query.delete("tab");
  query.sort();
  return query.toString();
}

export function ProjectContentTabs({ tabs, initialTab, parts, scopeLabel, lang }: {
  tabs: ProjectTab[];
  initialTab: string;
  parts: { href: string; label: string; current: boolean }[];
  scopeLabel: string;
  lang: Language;
}) {
  const fallback = tabs.find(tab => tab.id === initialTab)?.id ?? "overview";
  const [active, setActive] = useState<ProjectTabId>(fallback);
  const [targetHash, setTargetHash] = useState("");
  const buttons = useRef<(HTMLButtonElement | null)[]>([]);
  const content = useRef<HTMLDivElement>(null);
  const partHref = parts.find(part => part.current)?.href;

  useEffect(() => {
    const sync = () => {
      const url = new URL(window.location.href);
      setActive(hashTab(url.hash) ?? tabs.find(tab => tab.id === url.searchParams.get("tab"))?.id ?? "overview");
      setTargetHash(url.hash);
    };
    sync();
    window.addEventListener("popstate", sync);
    window.addEventListener("hashchange", sync);
    return () => {
      window.removeEventListener("popstate", sync);
      window.removeEventListener("hashchange", sync);
    };
  }, [fallback, partHref, tabs]);

  useEffect(() => {
    if (!targetHash) return;
    let id: string;
    try { id = decodeURIComponent(targetHash.slice(1)); } catch { return; }
    const target = document.getElementById(id);
    if (!target || !content.current?.contains(target)) return;
    for (let parent = target.parentElement; parent && parent !== content.current; parent = parent.parentElement) {
      if (parent instanceof HTMLDetailsElement) parent.open = true;
    }
    target.scrollIntoView({ block: "start", behavior: "instant" });
  }, [active, targetHash]);

  function select(id: ProjectTabId, hash = "") {
    setActive(id);
    setTargetHash(hash);
    const url = new URL(window.location.href);
    if (id === "overview") url.searchParams.delete("tab");
    else url.searchParams.set("tab", id);
    url.hash = hash;
    if (url.href !== window.location.href) window.history.pushState(null, "", url);
  }

  function onKeyDown(event: KeyboardEvent<HTMLButtonElement>, index: number) {
    let next: number;
    if (event.key === "ArrowRight") next = (index + 1) % tabs.length;
    else if (event.key === "ArrowLeft") next = (index + tabs.length - 1) % tabs.length;
    else if (event.key === "Home") next = 0;
    else if (event.key === "End") next = tabs.length - 1;
    else return;
    event.preventDefault();
    select(tabs[next]!.id);
    buttons.current[next]?.focus({ preventScroll: true });
  }

  function onLinkClick(event: MouseEvent<HTMLDivElement>) {
    if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    const anchor = (event.target as Element).closest("a");
    if (!anchor || anchor.target || anchor.hasAttribute("download")) return;
    const url = new URL(anchor.href, window.location.href);
    const current = new URL(window.location.href);
    if (url.origin !== current.origin || url.pathname !== current.pathname || queryWithoutTab(url) !== queryWithoutTab(current)) return;
    const tab = hashTab(url.hash) ?? tabs.find(item => item.id === url.searchParams.get("tab"))?.id;
    if (!tab) return;
    event.preventDefault();
    select(tab, url.hash);
  }

  return <div className="project-content-tabs" onClickCapture={onLinkClick}>
    <div className="detail-nav project-tab-list" role="tablist" aria-label={lang === "kz" ? "Жоба бөлімдері" : "Разделы проекта"}>
      {tabs.map((tab, index) => <button key={tab.id} ref={element => { buttons.current[index] = element; }} id={`project-tab-${tab.id}`} type="button" role="tab" aria-selected={active === tab.id} aria-controls={`project-panel-${tab.id}`} tabIndex={active === tab.id ? 0 : -1} onClick={() => select(tab.id)} onKeyDown={event => onKeyDown(event, index)}>{tab.label}</button>)}
    </div>
    {!!parts.length && <nav className="part-switch" aria-label={scopeLabel}><span>{lang === "kz" ? "Мәліметтер" : "Показать сведения"}</span>{parts.map(part => {
      const [path, search = ""] = part.href.split("?");
      const query = new URLSearchParams(search);
      if (active !== "overview") query.set("tab", active);
      return <Link key={part.href} href={`${path}?${query}`} scroll={false} aria-current={part.current ? "page" : undefined}>{part.label}</Link>;
    })}</nav>}
    <div ref={content}>
      {tabs.map(tab => <div key={tab.id} id={`project-panel-${tab.id}`} className="project-tab-panel" role="tabpanel" aria-labelledby={`project-tab-${tab.id}`} tabIndex={0} hidden={active !== tab.id}>{active === tab.id ? tab.content : null}</div>)}
    </div>
  </div>;
}
