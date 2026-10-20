"use client";

import { createContext, useContext, useId, useLayoutEffect, useRef, useState, type MouseEvent, type ReactNode } from "react";
import Link from "next/link";
import { Icon } from "./document-ui";

type CatalogueViewMode = "photo" | "map";
type CatalogueViewState = { view: CatalogueViewMode; switchView: (view: CatalogueViewMode) => void };
const CatalogueViewContext = createContext<CatalogueViewState | null>(null);

export function CatalogueView({ children, photo, map, initialView }: { children: ReactNode; photo: ReactNode; map: ReactNode; initialView: CatalogueViewMode }) {
  const [view, setView] = useState(initialView);
  const viewRef = useRef(view);
  const previousView = useRef(view);
  const scroll = useRef<Record<CatalogueViewMode, number>>({ photo: 0, map: 0 });
  const changeView = (next: CatalogueViewMode) => {
    if (next === viewRef.current) return;
    scroll.current[viewRef.current] = window.scrollY;
    const url = new URL(window.location.href);
    url.searchParams.set("view", next);
    window.history.pushState(window.history.state, "", url);
    viewRef.current = next;
    document.getElementById("main")?.classList.toggle("map-page", next === "map");
    setView(next);
  };
  useLayoutEffect(() => {
    const restore = () => {
      const next: CatalogueViewMode = new URL(window.location.href).searchParams.get("view") === "map" ? "map" : "photo";
      viewRef.current = next;
      document.getElementById("main")?.classList.toggle("map-page", next === "map");
      setView(next);
    };
    window.addEventListener("popstate", restore);
    return () => window.removeEventListener("popstate", restore);
  }, []);
  useLayoutEffect(() => {
    if (previousView.current !== view) {
      previousView.current = view;
      window.scrollTo({ top: scroll.current[view], behavior: "instant" });
    }
  }, [view]);
  return <CatalogueViewContext.Provider value={{ view, switchView: changeView }}>
    {children}
    {view === "map" ? map : photo}
  </CatalogueViewContext.Provider>;
}

export function CatalogueViewSwitch({ photoHref, mapHref }: { photoHref: string; mapHref: string }) {
  const state = useContext(CatalogueViewContext);
  if (!state) throw new Error("CatalogueViewSwitch must be inside CatalogueView");
  return <div className="view-switch">
    <Link href={photoHref} aria-current={state.view === "photo" ? "page" : undefined}><Icon name="grid" size={16} />Фото</Link>
    <Link href={mapHref} aria-current={state.view === "map" ? "page" : undefined}><Icon name="map" size={16} />Карта</Link>
  </div>;
}
export function CatalogueForm({ children, values, viewSwitch }: { children: ReactNode; values: Record<string, string | number>; viewSwitch?: ReactNode }) {
  const form = useRef<HTMLFormElement>(null);
  const viewState = useContext(CatalogueViewContext);
  if (!viewState) throw new Error("CatalogueForm must be inside CatalogueView");
  const switchCatalogueView = viewState.switchView;
  const [expanded, setExpanded] = useState(false);
  const filtersId = useId();
  const view = viewState.view;
  const isMap = view === "map";
  const currentValues: Record<string, string | number> = { ...values, view };
  const kazakh = values.lang === "kz";
  const valuesKey = JSON.stringify(currentValues);

  useLayoutEffect(() => {
    let frame = 0;
    const apply = () => {
      if (!form.current) return;
      // Native Back can restore edits made before submission instead of the applied filters.
      for (const control of form.current.elements) {
        if (!(control instanceof HTMLInputElement || control instanceof HTMLSelectElement)) continue;
        const value = currentValues[control.name];
        if (value === undefined) continue;
        if (control instanceof HTMLInputElement && control.type === "checkbox") control.checked = value === "true";
        else control.value = String(value);
      }
    };
    // Persisted native controls can be restored after the history event itself.
    const restore = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(apply);
    };
    restore();
    window.addEventListener("pageshow", restore);
    window.addEventListener("popstate", restore);
    return () => {
      cancelAnimationFrame(frame);
      window.removeEventListener("pageshow", restore);
      window.removeEventListener("popstate", restore);
    };
  }, [valuesKey]);

  function switchView(event: MouseEvent<HTMLFormElement>) {
    if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    const anchor = event.target instanceof Element ? event.target.closest(".view-switch a[href]") : null;
    if (!(anchor instanceof HTMLAnchorElement)) return;
    const next: CatalogueViewMode = new URL(anchor.href).searchParams.get("view") === "map" ? "map" : "photo";
    event.preventDefault();
    switchCatalogueView(next);
  }

  return <form ref={form} method="get" action="/" className="catalogue-form" onClickCapture={switchView}>
    <input name="view" type="hidden" value={view} />
    {isMap && <div className="map-catalogue-controls"><button type="button" className="catalogue-filter-toggle" aria-expanded={expanded} aria-controls={filtersId} onClick={() => setExpanded(open => !open)}>{expanded ? (kazakh ? "Сүзгілерді жасыру" : "Скрыть фильтры") : (kazakh ? "Сүзгілер" : "Фильтры")} <span aria-hidden="true">{expanded ? "↑" : "↓"}</span></button>{viewSwitch}</div>}
    <div id={filtersId} data-expanded={!isMap || expanded} className="catalogue-filter-panel">{children}</div>
  </form>;
}

