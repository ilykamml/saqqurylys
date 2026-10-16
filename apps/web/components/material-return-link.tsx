"use client";

import Link from "next/link";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import type { Language } from "../lib/i18n";
import { documentReturnLocation } from "../lib/catalogue-location";

const pendingKey = "saq-material-entry";
const stateKey = "saqMaterialReturn";
type MaterialEntry = { material: string; from: string; historyLength?: number };

function validEntry(value: unknown, material: string): value is MaterialEntry {
  if (!value || typeof value !== "object") return false;
  const entry = value as Partial<MaterialEntry>;
  return entry.material === material && typeof entry.from === "string"
    && documentReturnLocation(entry.from, material) === entry.from;
}

/** Preserve the actual browser entry, including the selected tab and its scroll position. */
export function trackMaterialEntry(event: MouseEvent) {
  if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
  const anchor = event.target instanceof Element ? event.target.closest("a[href]") : null;
  if (!(anchor instanceof HTMLAnchorElement) || anchor.target && anchor.target !== "_self" || anchor.hasAttribute("download") || anchor.classList.contains("back-link")) return;
  const destination = new URL(anchor.href, window.location.href);
  if (destination.origin !== window.location.origin || !destination.pathname.startsWith("/materials/")) return;
  const entry = { material: destination.pathname, from: window.location.pathname + window.location.search + window.location.hash, historyLength: window.history.length };
  if (!validEntry(entry, destination.pathname)) return;
  try { sessionStorage.setItem(pendingKey, JSON.stringify(entry)); } catch { /* The safe explicit fallback remains available. */ }
}

export function MaterialReturnLink({ fallback, children, lang }: { fallback: string; children: ReactNode; lang: Language }) {
  const pathname = usePathname();
  const query = useSearchParams();
  const router = useRouter();
  const [entry, setEntry] = useState<MaterialEntry | null>(null);
  const retained = useRef<MaterialEntry | null>(null);
  useEffect(() => {
    let saved: unknown = window.history.state?.[stateKey];
    try {
      const pending = sessionStorage.getItem(pendingKey);
      if (pending) {
        const candidate: unknown = JSON.parse(pending);
        if (validEntry(candidate, pathname)) {
          saved = candidate;
          sessionStorage.removeItem(pendingKey);
        }
      }
    } catch { /* Direct visits still use the explicit fallback. */ }
    const explicit = { material: pathname, from: documentReturnLocation(query.get("from") ?? "", pathname) ?? fallback };
    const selected = validEntry(saved, pathname) ? saved : retained.current?.material === pathname ? retained.current : validEntry(explicit, pathname) ? explicit : null;
    retained.current = selected;
    setEntry(selected);
    if (selected) window.history.replaceState({ ...window.history.state, [stateKey]: selected }, "");
  }, [pathname, query, fallback]);
  const label = entry ? entry.from.startsWith("/projects/") ? (lang === "kz" ? "ЖК-ге оралу" : "Вернуться к ЖК")
    : entry.from.startsWith("/reports/") ? (lang === "kz" ? "Есепке оралу" : "Вернуться в отчёт")
      : entry.from.startsWith("/companies/") ? (lang === "kz" ? "Компанияға оралу" : "Вернуться к компании")
        : entry.from.startsWith("/materials/") ? (lang === "kz" ? "Материалға оралу" : "Вернуться к материалу")
          : (lang === "kz" ? "Каталогқа оралу" : "Вернуться в каталог") : children;
  return <Link className="back-link" href={entry?.from ?? fallback} onClick={event => {
    if (!entry || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || entry.historyLength !== window.history.length - 1) return;
    event.preventDefault();
    router.back();
  }}>← {label}</Link>;
}
