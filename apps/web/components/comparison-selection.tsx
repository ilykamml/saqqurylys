"use client";

import Link from "next/link";
import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { usePathname } from "next/navigation";
import { dictionary, href, type Language } from "../lib/i18n";
import { moveIn } from "./motion";

type Selection = { id: string; name: string };
const Context = createContext<{ items: Selection[]; initialized: boolean; toggle: (item: Selection) => void; replace: (items: Selection[]) => void } | null>(null);
const storageKey = "saq-comparison";

export function ComparisonProvider({ children }: { children: ReactNode }) {
  const [items, setItems] = useState<Selection[]>([]);
  const ready = useRef(false);
  const [initialized, setInitialized] = useState(false);
  useEffect(() => {
    try {
      const stored: unknown = JSON.parse(localStorage.getItem(storageKey) ?? "[]");
      if (Array.isArray(stored)) setItems(stored.filter((item): item is Selection => !!item && typeof item.id === "string" && typeof item.name === "string").slice(0, 4));
    } catch { /* Selection still works when browser storage is unavailable. */ }
    ready.current = true;
    setInitialized(true);
  }, []);
  const replace = useCallback((next: Selection[]) => {
    const unique = next.filter((item, index, all) => all.findIndex(other => other.id === item.id) === index).slice(0, 4);
    setItems(unique);
    try { localStorage.setItem(storageKey, JSON.stringify(unique)); } catch { /* In-memory selection remains usable. */ }
  }, []);
  const toggle = (item: Selection) => {
    setItems(previous => {
      const next = previous.some(other => other.id === item.id) ? previous.filter(other => other.id !== item.id) : previous.length < 4 ? [...previous, item] : previous;
      if (ready.current) try { localStorage.setItem(storageKey, JSON.stringify(next)); } catch { /* In-memory selection remains usable. */ }
      return next;
    });
  };
  return <Context.Provider value={{ items, initialized, toggle, replace }}>{children}</Context.Provider>;
}

export function CompareToggle({ id, name, lang, compact = false }: Selection & { lang: Language; compact?: boolean }) {
  const selection = useContext(Context);
  const selected = selection?.items.some(item => item.id === id) ?? false;
  const full = !selected && selection?.items.length === 4;
  const text = selected ? (lang === "kz" ? "Салыстыруда" : "В сравнении") : full ? (lang === "kz" ? "4 нысан таңдалды" : "Уже выбрано 4 ЖК") : compact ? (lang === "kz" ? "+ Салыстыру" : "+ Сравнить") : (lang === "kz" ? "+ Салыстыруға" : "+ В сравнение");
  return <button type="button" className={compact ? "text-button compare-toggle" : "secondary compare-toggle"} aria-pressed={selected} disabled={full} onClick={() => selection?.toggle({ id, name })}>{text}</button>;
}

export function ComparisonTray({ lang }: { lang: Language }) {
  const selection = useContext(Context);
  const path = usePathname();
  const tray = useRef<HTMLDivElement>(null);
  const [mounted, setMounted] = useState(false);
  useEffect(() => { setMounted(true); }, []);
  const count = selection?.items.length ?? 0;
  useEffect(() => { if (mounted && count) moveIn(tray.current); }, [mounted, count]);
  if (!mounted || !selection || !count || path === "/compare" || path.startsWith("/admin")) return null;
  return <div ref={tray} className="comparison-tray no-print" aria-label={dictionary(lang).compare}>
    <div><strong>{lang === "kz" ? "Салыстыру" : "В сравнении"}</strong><span>{selection.items.map(item => item.name).join(", ")}</span></div>
    <Link className="button" href={href("/compare", lang, { ids: selection.items.map(item => item.id).join(",") })}>{dictionary(lang).compare} <span className="button-count">{count}</span></Link>
    <button className="icon-button secondary" aria-label={lang === "kz" ? "Таңдауды тазарту" : "Очистить выбор"} onClick={() => selection.replace([])}>×</button>
  </div>;
}

export function ComparisonSync({ projects }: { projects: Selection[] }) {
  const selection = useContext(Context);
  const replace = selection?.replace;
  const signature = projects.map(project => project.id).join(",");
  useEffect(() => { if (selection?.initialized) replace?.(projects); }, [signature, selection?.initialized, replace]);
  return null;
}

export function ShareComparison({ lang }: { lang: Language }) {
  const [copied, setCopied] = useState(false);
  const [showUrl, setShowUrl] = useState(false);
  const [url, setUrl] = useState("");
  return <div className="share-control"><button type="button" className="secondary" onClick={async () => {
    const address = window.location.href;
    try { await navigator.clipboard.writeText(address); setCopied(true); } catch { setUrl(address); setShowUrl(true); }
  }}>{copied ? (lang === "kz" ? "Сілтеме көшірілді" : "Ссылка скопирована") : (lang === "kz" ? "Бөлісу" : "Поделиться")}</button>{showUrl && <input aria-label={lang === "kz" ? "Салыстыру сілтемесі" : "Ссылка на сравнение"} readOnly value={url} onFocus={event => event.target.select()} />}</div>;
}
