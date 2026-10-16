"use client";

import { useState } from "react";
import type { Language } from "../lib/i18n";

type DocumentPreviewData = {
  status: "ready" | "pending" | "unavailable";
  pageCount: number | null;
  pages: { pageNumber: number; width: number; height: number; imageUrl: string }[];
};

export function DocumentPreview({ preview, title, lang }: { preview: DocumentPreviewData; title: string; lang: Language }) {
  const [expanded, setExpanded] = useState(false);
  const first = preview.pages[0];
  const pageLabel = lang === "kz" ? "Бет" : "Страница";
  return <section className="panel document-preview" aria-labelledby="document-preview-heading">
    <h2 id="document-preview-heading">{lang === "kz" ? "Құжатты алдын ала қарау" : "Предпросмотр документа"}</h2>
    {preview.status === "pending" && <p role="status">{lang === "kz" ? "Құжатты алдын ала қарау дайындалып жатыр." : "Предпросмотр документа готовится."}</p>}
    {preview.status === "unavailable" && <p className="muted">{first
      ? (lang === "kz" ? "Дайын беттер қолжетімді. Құжатты толық алдын ала қарау әзірге қолжетімсіз." : "Доступны подготовленные страницы. Полный предпросмотр сейчас недоступен.")
      : (lang === "kz" ? "Құжаттың бұл нұсқасын алдын ала қарау қолжетімсіз." : "Предпросмотр этой версии документа недоступен.")}</p>}
    {preview.status === "ready" && !first && <p className="muted">{lang === "kz" ? "Бұл нұсқада дайын беттер жоқ." : "У этой версии нет готовых страниц предпросмотра."}</p>}
    {first && <figure>
      <img src={first.imageUrl} alt={`${title}. ${pageLabel} ${first.pageNumber}`} width={first.width} height={first.height} loading="eager" decoding="async" style={{ display: "block", maxWidth: "100%", height: "auto" }} />
      <figcaption>{pageLabel} {first.pageNumber}{preview.pageCount !== null && ` ${lang === "kz" ? "/" : "из"} ${preview.pageCount}`}</figcaption>
    </figure>}
    {preview.pages.length > 1 && <details onToggle={event => setExpanded(event.currentTarget.open)}>
      <summary>{lang === "kz" ? "Басқа дайын беттер" : "Остальные готовые страницы"} ({preview.pages.length - 1})</summary>
      {expanded && preview.pages.slice(1).map(page => <figure key={page.pageNumber}>
        <img src={page.imageUrl} alt={`${title}. ${pageLabel} ${page.pageNumber}`} width={page.width} height={page.height} loading="lazy" decoding="async" style={{ display: "block", maxWidth: "100%", height: "auto" }} />
        <figcaption>{pageLabel} {page.pageNumber}{preview.pageCount !== null && ` ${lang === "kz" ? "/" : "из"} ${preview.pageCount}`}</figcaption>
      </figure>)}
    </details>}
  </section>;
}
