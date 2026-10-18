"use client";

import Link from "next/link";
import { useEffect, useState, type ReactNode } from "react";
import { usePathname, useRouter } from "next/navigation";
import { catalogueLocation } from "../lib/catalogue-location";

const pendingKey = "saq-project-entry";
const stateKey = "saqProjectReturn";
type ProjectEntry = { project: string; from: string; entryId: string };

function validEntry(value: unknown, project: string): value is ProjectEntry {
  if (!value || typeof value !== "object") return false;
  const entry = value as Partial<ProjectEntry>;
  return entry.project === project && typeof entry.from === "string"
    && catalogueLocation(entry.from) === entry.from && typeof entry.entryId === "string";
}

/** Record only real catalogue-to-project navigation, after the card/map origin is saved. */
export function trackProjectEntry(event: Pick<MouseEvent, "defaultPrevented" | "button" | "metaKey" | "ctrlKey" | "shiftKey" | "altKey" | "target">) {
  if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || window.location.pathname !== "/") return;
  const anchor = event.target instanceof Element ? event.target.closest("a[href]") : null;
  if (!(anchor instanceof HTMLAnchorElement) || anchor.target && anchor.target !== "_self" || anchor.hasAttribute("download")) return;
  const destination = new URL(anchor.href, window.location.href);
  if (destination.origin !== window.location.origin || !/^\/projects\/[^/]+$/.test(destination.pathname)) return;
  const from = catalogueLocation(window.location.pathname + window.location.search + window.location.hash);
  if (!from) return;
  try { sessionStorage.setItem(pendingKey, JSON.stringify({ project: destination.pathname, from, entryId: crypto.randomUUID() })); }
  catch { /* The explicit catalogue URL remains the safe fallback. */ }
}

/** Use the retained browser entry for an immediate ordinary return; direct visits keep a safe link. */
export function ProjectReturnLink({ fallback, children }: { fallback: string; children: ReactNode }) {
  const pathname = usePathname();
  const router = useRouter();
  const [entry, setEntry] = useState<ProjectEntry | null>(null);
  useEffect(() => {
    let saved: unknown = window.history.state?.[stateKey];
    try {
      const pending = sessionStorage.getItem(pendingKey);
      if (pending) {
        const candidate: unknown = JSON.parse(pending);
        if (validEntry(candidate, pathname)) { saved = candidate; sessionStorage.removeItem(pendingKey); }
      }
    } catch { /* Direct visits still use the explicit fallback. */ }
    const selected = validEntry(saved, pathname) ? saved : null;
    setEntry(selected);
    if (selected) window.history.replaceState({ ...window.history.state, [stateKey]: selected }, "");
  }, [pathname, fallback]);
  return <Link className="back-link" href={entry?.from ?? fallback} onClick={event => {
    if (!entry || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || window.history.state?.[stateKey]?.entryId !== entry.entryId) return;
    event.preventDefault();
    router.back();
  }}>← {children}</Link>;
}
