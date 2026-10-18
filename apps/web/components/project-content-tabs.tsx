"use client";

import Link from "next/link";
import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type MouseEvent, type ReactNode } from "react";
import type { Language } from "../lib/i18n";
import { animateMotion } from "./motion";

type ProjectTabId = "overview" | "documents" | "construction" | "history" | "company" | "neighborhood";
type ProjectTab = { id: ProjectTabId; label: string; content: ReactNode };

function hashTab(hash: string): ProjectTabId | undefined {
  if (hash === "#report" || hash === "#object-details" || hash === "#summary" || hash === "#risk-factors" || hash === "#source-facts" || hash === "#bases" || hash === "#findings" || hash === "#terms" || hash === "#gaps" || hash.startsWith("#finding-") || hash.startsWith("#report-event-") || hash.startsWith("#report-deadline-") || hash.startsWith("#report-part-")) return "overview";
  if (hash === "#documents" || hash === "#sources") return "documents";
  if (hash === "#construction" || hash.startsWith("#project-deadline-")) return "construction";
  if (hash === "#history" || hash.startsWith("#event-")) return "history";
  if (hash === "#participants" || hash === "#company" || hash.startsWith("#part-")) return "company";
  if (hash === "#location" || hash === "#neighborhood") return "neighborhood";
}

function targetTab(hash: string): ProjectTabId | undefined {
  let id: string;
  try { id = decodeURIComponent(hash.slice(1)); } catch { return hashTab(hash); }
  const panel = document.getElementById(id)?.closest(".project-tab-panel");
  return panel ? panel.id.replace("project-panel-", "") as ProjectTabId : hashTab(hash);
}

function queryWithoutTab(url: URL): string {
  const query = new URLSearchParams(url.search);
  query.delete("tab");
  query.sort();
  return query.toString();
}

export function ProjectContentTabs({ tabs, initialTab, parts, scopeLabel, lang, projectHref }: {
  tabs: ProjectTab[];
  initialTab: string;
  parts: { href: string; label: string; current: boolean }[];
  scopeLabel: string;
  lang: Language;
  projectHref: string;
}) {
  const fallback = tabs.find(tab => tab.id === initialTab)?.id ?? "overview";
  const [active, setActive] = useState<ProjectTabId>(fallback);
  const [targetHash, setTargetHash] = useState("");
  const buttons = useRef<(HTMLAnchorElement | null)[]>([]);
  const tabList = useRef<HTMLDivElement>(null);
  const indicator = useRef<HTMLSpanElement>(null);
  const indicatorAnimation = useRef<Animation | undefined>(undefined);
  const previous = useRef<ProjectTabId>(fallback);
  const content = useRef<HTMLDivElement>(null);
  const firstLocationSync = useRef(true);
  const restoreBrowserScroll = useRef(false);
  const partHref = parts.find(part => part.current)?.href;
  const tabIds = tabs.map(tab => tab.id).join(",");
  const queryJoin = projectHref.includes("?") ? "&" : "?";

  useEffect(() => {
    const opened: HTMLDetailsElement[] = [];
    const beforePrint = () => {
      for (const detail of content.current?.querySelectorAll("details:not([open])") ?? []) {
        if (detail instanceof HTMLDetailsElement) { detail.open = true; opened.push(detail); }
      }
    };
    const afterPrint = () => { for (const detail of opened.splice(0)) detail.open = false; };
    window.addEventListener("beforeprint", beforePrint);
    window.addEventListener("afterprint", afterPrint);
    return () => { window.removeEventListener("beforeprint", beforePrint); window.removeEventListener("afterprint", afterPrint); };
  }, []);
  function reserveViewport() {
    const element = content.current;
    if (!element) return;
    // A shorter panel must not shrink the document underneath the current viewport.
    element.style.minHeight = `${Math.max(0, window.innerHeight - element.getBoundingClientRect().top)}px`;
  }

  useLayoutEffect(() => () => indicatorAnimation.current?.cancel(), []);

  useLayoutEffect(() => {
    const list = tabList.current;
    const line = indicator.current;
    if (!list || !line) return;
    const changed = previous.current !== active;
    const placeIndicator = (travel = false) => {
      const button = buttons.current[tabs.findIndex(tab => tab.id === active)];
      if (!button) return;
      const left = button.offsetLeft;
      if (travel) {
        const right = left + button.offsetWidth;
        if (left < list.scrollLeft) list.scrollLeft = left;
        else if (right > list.scrollLeft + list.clientWidth) list.scrollLeft = right - list.clientWidth;
      }
      const target = button.getBoundingClientRect();
      const transform = `translateX(${left}px)`;
      const width = `${target.width}px`;
      if (!travel && line.style.width === width && line.style.transform === transform) return;
      const from = line.getBoundingClientRect();
      indicatorAnimation.current?.cancel();
      line.style.width = width;
      line.style.transform = transform;
      list.dataset.indicatorReady = "true";
      if (travel && from.width > 0 && target.width > 0) {
        indicatorAnimation.current = animateMotion(line, [
          { transform: `translateX(${left + from.left - target.left}px) scaleX(${from.width / target.width})` },
          { transform },
        ], { duration: 320, easing: "cubic-bezier(.22,.75,.2,1)" });
      }
    };
    placeIndicator(changed);
    const forward = tabs.findIndex(tab => tab.id === active) > tabs.findIndex(tab => tab.id === previous.current);
    const animation = changed && !targetHash ? animateMotion(document.getElementById(`project-panel-${active}`), [
      { transform: `translateX(${forward ? 18 : -18}px)`, clipPath: forward ? "inset(0 0 0 4%)" : "inset(0 4% 0 0)" },
      { transform: "translateX(0)", clipPath: "inset(0)" },
    ], { duration: 320, easing: "cubic-bezier(.22,.75,.2,1)" }) : undefined;
    previous.current = active;
    const resize = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(() => placeIndicator());
    resize?.observe(list);
    for (const button of buttons.current) if (button) resize?.observe(button);
    return () => { resize?.disconnect(); animation?.cancel(); };
  }, [active, tabs, targetHash]);

  useEffect(() => {
    const sync = () => {
      const url = new URL(window.location.href);
      if (firstLocationSync.current) {
        const navigation = performance.getEntriesByType("navigation")[0] as PerformanceNavigationTiming | undefined;
        restoreBrowserScroll.current = !!url.hash && (navigation?.type === "reload" || navigation?.type === "back_forward");
        firstLocationSync.current = false;
      }
      const next = targetTab(url.hash) ?? (tabIds.split(",").find(id => id === url.searchParams.get("tab")) as ProjectTabId | undefined) ?? "overview";
      if (next !== previous.current) reserveViewport();
      setActive(next);
      setTargetHash(url.hash);
    };
    sync();
    window.addEventListener("popstate", sync);
    window.addEventListener("hashchange", sync);
    return () => {
      window.removeEventListener("popstate", sync);
      window.removeEventListener("hashchange", sync);
    };
    // Server refreshes replace tab content, not the reader's navigation or scroll target.
  }, [fallback, partHref, tabIds]);

  useEffect(() => {
    if (!targetHash) return;
    let id: string;
    try { id = decodeURIComponent(targetHash.slice(1)); } catch { return; }
    const target = document.getElementById(id);
    if (!target || !content.current?.contains(target)) return;
    if (target instanceof HTMLDetailsElement) target.open = true;
    for (let parent = target.parentElement; parent && parent !== content.current; parent = parent.parentElement) {
      if (parent instanceof HTMLDetailsElement) parent.open = true;
    }
    if (restoreBrowserScroll.current) { restoreBrowserScroll.current = false; return; }
    target.scrollIntoView({ block: "start", behavior: "instant" });
  }, [active, targetHash]);

  function select(id: ProjectTabId, hash = "") {
    if (id !== active) reserveViewport();
    setActive(id);
    setTargetHash(hash);
    const url = new URL(window.location.href);
    if (id === "overview") url.searchParams.delete("tab");
    else url.searchParams.set("tab", id);
    url.hash = hash;
    if (url.href !== window.location.href) window.history.pushState(null, "", url);
  }

  function onKeyDown(event: KeyboardEvent<HTMLAnchorElement>, index: number) {
    let next: number;
    if (event.key === " ") { event.preventDefault(); select(tabs[index]!.id); return; }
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
    const tab = targetTab(url.hash) ?? tabs.find(item => item.id === url.searchParams.get("tab"))?.id;
    if (!tab) return;
    event.preventDefault();
    select(tab, url.hash);
  }

  return <div className="project-content-tabs" onClickCapture={onLinkClick}>
    <div ref={tabList} className="detail-nav project-tab-list" role="tablist" aria-label={lang === "kz" ? "Жоба бөлімдері" : "Разделы проекта"}>
      {tabs.map((tab, index) => <a key={tab.id} ref={element => { buttons.current[index] = element; }} id={`project-tab-${tab.id}`} href={tab.id === "overview" ? projectHref : `${projectHref}${queryJoin}tab=${tab.id}`} role="tab" data-label={tab.label} aria-selected={active === tab.id} aria-controls={`project-panel-${tab.id}`} tabIndex={active === tab.id ? 0 : -1} onClick={event => { if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return; event.preventDefault(); select(tab.id); }} onKeyDown={event => onKeyDown(event, index)}><span>{tab.label}</span></a>)}
      <span ref={indicator} className="project-tab-indicator" aria-hidden="true" />
    </div>
    {!!parts.length && <nav className="part-switch" aria-label={scopeLabel}><span>{lang === "kz" ? "Мәліметтер" : "Показать сведения"}</span>{parts.map(part => {
      const [path, search = ""] = part.href.split("?");
      const query = new URLSearchParams(search);
      if (active !== "overview") query.set("tab", active);
      return <Link key={part.href} href={`${path}?${query}`} scroll={false} aria-current={part.current ? "page" : undefined}>{part.label}</Link>;
    })}</nav>}
    <div ref={content} className="project-tab-panels">
      {tabs.map(tab => <div key={tab.id} id={`project-panel-${tab.id}`} className="project-tab-panel" role="tabpanel" aria-labelledby={`project-tab-${tab.id}`} tabIndex={0} hidden={active !== tab.id}>{tab.content}</div>)}
    </div>
  </div>;
}
