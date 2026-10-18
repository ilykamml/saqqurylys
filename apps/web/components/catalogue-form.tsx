"use client";

import { useId, useLayoutEffect, useRef, useState, type MouseEvent, type ReactNode } from "react";
import { useRouter } from "next/navigation";

export function CatalogueForm({ children, values, viewSwitch }: { children: ReactNode; values: Record<string, string | number>; viewSwitch?: ReactNode }) {
  const form = useRef<HTMLFormElement>(null);
  const router = useRouter();
  const [expanded, setExpanded] = useState(false);
  const filtersId = useId();
  const isMap = values.view === "map";
  const kazakh = values.lang === "kz";
  const valuesKey = JSON.stringify(values);

  useLayoutEffect(() => {
    let frame = 0;
    const apply = () => {
      if (!form.current) return;
      // Native Back can restore edits made before submission instead of the applied filters.
      for (const control of form.current.elements) {
        if (!(control instanceof HTMLInputElement || control instanceof HTMLSelectElement)) continue;
        const value = values[control.name];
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
    // Map selection and loaded photo pages update history without a server render.
    const destination = new URL(window.location.href);
    destination.searchParams.set("view", new URL(anchor.href).searchParams.get("view") === "map" ? "map" : "photo");
    destination.hash = "";
    event.preventDefault();
    router.push(`${destination.pathname}${destination.search}`, { scroll: false });
  }

  return <form ref={form} method="get" action="/" className="catalogue-form" onClickCapture={switchView}>
    {isMap && <div className="map-catalogue-controls"><button type="button" className="catalogue-filter-toggle" aria-expanded={expanded} aria-controls={filtersId} onClick={() => setExpanded(open => !open)}>{expanded ? (kazakh ? "Сүзгілерді жасыру" : "Скрыть фильтры") : (kazakh ? "Сүзгілер" : "Фильтры")} <span aria-hidden="true">{expanded ? "↑" : "↓"}</span></button>{viewSwitch}</div>}
    <div id={filtersId} data-expanded={!isMap || expanded} className="catalogue-filter-panel">{children}</div>
  </form>;
}
