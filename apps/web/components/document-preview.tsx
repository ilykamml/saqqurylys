"use client";

import { useEffect, useState, type ReactNode } from "react";
import type { PublicDocumentPreview } from "@saq/db";
import type { Language } from "../lib/i18n";

export function DocumentPreview({ preview, title, lang }: { preview: PublicDocumentPreview; title: string; lang: Language }) {
  const [pageIndex, setPageIndex] = useState(0);
  const [zoomed, setZoomed] = useState(false);
  const page = preview.pages[Math.min(pageIndex, preview.pages.length - 1)];
  const pageLabel = lang === "kz" ? "Бет" : "Страница";
  const totalLabel = preview.pageCount === null ? "" : lang === "kz" ? `, барлығы ${preview.pageCount} бет` : ` из ${preview.pageCount}`;
  return <section className="panel document-preview" aria-labelledby="document-preview-heading">
    <h2 id="document-preview-heading">{lang === "kz" ? "Құжатты алдын ала қарау" : "Предпросмотр документа"}</h2>
    {preview.limitedToPages !== undefined && <p className="muted">{lang === "kz"
      ? `Шектеулі алдын ала қарау: алғашқы ${preview.limitedToPages} бетке дейін. Толық құжатты дереккөз сілтемесінен ашыңыз.`
      : `Ограниченный предпросмотр: до ${preview.limitedToPages} первой страницы. Полный документ доступен по ссылке на источник.`}</p>}
    <p className="muted">{lang === "kz"
      ? "Бет суретінің дайын болуы мәтінді тану аяқталды дегенді білдірмейді. Мәтінді алу күйі құжаттың метадеректерінде көрсетілген."
      : "Готовность изображения страницы не означает завершение распознавания текста. Статус извлечения указан в метаданных документа."}</p>
    {preview.status === "pending" && <p role="status">{lang === "kz" ? "Құжатты алдын ала қарау дайындалып жатыр." : "Предпросмотр документа готовится."}</p>}
    {preview.status === "unavailable" && <p className="muted">{page
      ? (lang === "kz" ? "Дайын беттер қолжетімді. Құжатты толық алдын ала қарау әзірге қолжетімсіз." : "Доступны подготовленные страницы. Полный предпросмотр сейчас недоступен.")
      : (lang === "kz" ? "Құжаттың бұл нұсқасын алдын ала қарау қолжетімсіз." : "Предпросмотр этой версии документа недоступен.")}</p>}
    {preview.status === "ready" && !page && <p className="muted">{lang === "kz" ? "Бұл нұсқада дайын беттер жоқ." : "У этой версии нет готовых страниц предпросмотра."}</p>}
    {page && <>
      <nav className="document-preview-controls" aria-label={lang === "kz" ? "Құжат беттері" : "Страницы документа"}>
        <button type="button" disabled={pageIndex === 0} onClick={() => setPageIndex(index => index - 1)} aria-label={lang === "kz" ? "Алдыңғы бет" : "Предыдущая страница"}>←</button>
        <label>{pageLabel} <select aria-label={lang === "kz" ? "Бетті таңдау" : "Выбрать страницу"} value={page.pageNumber} onChange={event => setPageIndex(preview.pages.findIndex(item => item.pageNumber === Number(event.target.value)))}>
          {preview.pages.map(item => <option key={item.pageNumber} value={item.pageNumber}>{item.pageNumber}</option>)}
        </select>{totalLabel}</label>
        <button type="button" disabled={pageIndex >= preview.pages.length - 1} onClick={() => setPageIndex(index => index + 1)} aria-label={lang === "kz" ? "Келесі бет" : "Следующая страница"}>→</button>
        <button type="button" className="secondary" aria-pressed={zoomed} onClick={() => setZoomed(value => !value)}>{zoomed ? (lang === "kz" ? "Бетті толық көрсету" : "Страница целиком") : (lang === "kz" ? "Үлкейту" : "Увеличить")}</button>
      </nav>
      {(preview.pageCount === null || preview.pages.length < preview.pageCount) && <p className="muted">{lang === "kz" ? `Дайын беттер: ${preview.pages.length}. Таңдауда тек дайын беттер көрсетілген.` : `Готовых страниц: ${preview.pages.length}. В выборе показаны только подготовленные страницы.`}</p>}
      <figure>
        <div className="document-preview-viewport" tabIndex={0} role="region" aria-label={lang === "kz" ? "Бет суреті" : "Изображение страницы"}>
          <img key={page.imageUrl} className={zoomed ? "document-preview-image is-zoomed" : "document-preview-image"} src={page.imageUrl} alt={`${title}. ${pageLabel} ${page.pageNumber}`} width={page.width} height={page.height} loading="eager" decoding="async" />
        </div>
        <figcaption aria-live="polite">{pageLabel} {page.pageNumber}{totalLabel}</figcaption>
      </figure>
    </>}
  </section>;
}

export function DocumentEvidence({ children, fragmentIds, lang, citationOnly = false }: { children: ReactNode; fragmentIds: string[]; lang: Language; citationOnly?: boolean }) {
  const [open, setOpen] = useState(false);
  const [hasCitation, setHasCitation] = useState(false);
  useEffect(() => {
    function followCitation() {
      let id: string;
      try { id = decodeURIComponent(window.location.hash.replace(/^#fragment-/, "")); } catch { return; }
      if (fragmentIds.includes(id)) { setHasCitation(true); setOpen(true); }
    }
    followCitation();
    window.addEventListener("hashchange", followCitation);
    return () => window.removeEventListener("hashchange", followCitation);
  }, [fragmentIds]);
  if (citationOnly && !hasCitation) return null;
  return <details className="document-evidence" open={open} onToggle={event => setOpen(event.currentTarget.open)}>
    <summary>{lang === "kz" ? "Таңдалған нұсқаның сақталған мәтіні мен дәйексөздері" : "Сохранённый текст и цитаты выбранной версии"}</summary>
    {children}
  </details>;
}
