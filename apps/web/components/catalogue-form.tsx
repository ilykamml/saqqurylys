"use client";

import { useLayoutEffect, useRef, useState, type ReactNode } from "react";

export function CatalogueForm({ children, values }: { children: ReactNode; values: Record<string, string | number> }) {
  const form = useRef<HTMLFormElement>(null);
  const [filtersOpen, setFiltersOpen] = useState(false);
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

  return <form ref={form} method="get" action="/" className="catalogue-form" data-filters-open={filtersOpen}>
    <button type="button" className="catalogue-filter-toggle" aria-expanded={filtersOpen} onClick={() => setFiltersOpen(open => !open)}>
      {kazakh ? (filtersOpen ? "Сүзгілерді жасыру" : "Сүзгілер мен сұрыптау") : (filtersOpen ? "Скрыть фильтры" : "Фильтры и сортировка")} {filtersOpen ? "↑" : "↓"}
    </button>
    {children}
  </form>;
}
