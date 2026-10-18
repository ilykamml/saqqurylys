"use client";

import { useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";

export function CatalogueForm({ children, values, viewSwitch }: { children: ReactNode; values: Record<string, string | number>; viewSwitch?: ReactNode }) {
  const form = useRef<HTMLFormElement>(null);
  const [expanded, setExpanded] = useState(false);
  const filtersId = useId();
  const isMap = values.view === "map";
  const kazakh = values.lang === "kz";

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
  }, [values]);

  return <form ref={form} method="get" action="/" className="catalogue-form">
    {isMap && <div className="map-catalogue-controls"><button type="button" className="catalogue-filter-toggle" aria-expanded={expanded} aria-controls={filtersId} onClick={() => setExpanded(open => !open)}>{expanded ? (kazakh ? "Сүзгілерді жасыру" : "Скрыть фильтры") : (kazakh ? "Сүзгілер" : "Фильтры")} <span aria-hidden="true">{expanded ? "↑" : "↓"}</span></button>{viewSwitch}</div>}
    <div id={filtersId} data-expanded={!isMap || expanded} className="catalogue-filter-panel">{children}</div>
  </form>;
}
