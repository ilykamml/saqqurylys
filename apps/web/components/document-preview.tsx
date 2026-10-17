"use client";

import { useState } from "react";
import type { PublicDocumentPreview } from "@saq/db";
import type { Language } from "../lib/i18n";

export function DocumentPreview({ preview, title, lang }: { preview: PublicDocumentPreview; title: string; lang: Language }) {
  const [expanded, setExpanded] = useState(false);
  const first = preview.pages[0];
  const pageLabel = lang === "kz" ? "Бет" : "Страница";
  const totalLabel = preview.pageCount === null ? "" : lang === "kz" ? ` (${preview.pageCount} бет)` : ` из ${preview.pageCount}`;
  return <section className="panel document-preview" aria-labelledby="document-preview-heading">
    <h2 id="document-preview-heading">{lang === "kz" ? "Құжатты алдын ала қарау" : "Предпросмотр документа"}</h2>
    {preview.limitedToPages !== undefined && <p className="muted">{lang === "kz"
      ? `Шектеулі алдын ала қарау: алғашқы ${preview.limitedToPages} бетке дейін. Толық құжатты дереккөз сілтемесінен ашыңыз.`
      : `Ограниченный предпросмотр: до ${preview.limitedToPages} первой страницы. Полный документ доступен по ссылке на источник.`}</p>}
    <p className="muted">{lang === "kz"
      ? "Бет суретінің дайын болуы мәтінді тану аяқталды дегенді білдірмейді. Мәтінді алу күйі құжаттың метадеректерінде көрсетілген."
      : "Готовность изображения страницы не означает завершение распознавания текста. Статус извлечения указан в метаданных документа."}</p>
    {preview.status === "pending" && <p role="status">{lang === "kz" ? "Құжатты алдын ала қарау дайындалып жатыр." : "Предпросмотр документа готовится."}</p>}
    {preview.status === "unavailable" && <p className="muted">{first
      ? (lang === "kz" ? "Дайын беттер қолжетімді. Құжатты толық алдын ала қарау әзірге қолжетімсіз." : "Доступны подготовленные страницы. Полный предпросмотр сейчас недоступен.")
      : (lang === "kz" ? "Құжаттың бұл нұсқасын алдын ала қарау қолжетімсіз." : "Предпросмотр этой версии документа недоступен.")}</p>}
    {preview.status === "ready" && !first && <p className="muted">{lang === "kz" ? "Бұл нұсқада дайын беттер жоқ." : "У этой версии нет готовых страниц предпросмотра."}</p>}
    {first && <figure>
      <img src={first.imageUrl} alt={`${title}. ${pageLabel} ${first.pageNumber}`} width={first.width} height={first.height} loading="eager" decoding="async" style={{ display: "block", maxWidth: "100%", height: "auto" }} />
      <figcaption>{pageLabel} {first.pageNumber}{totalLabel}</figcaption>
    </figure>}
    {preview.pages.length > 1 && <details onToggle={event => setExpanded(event.currentTarget.open)}>
      <summary>{lang === "kz" ? "Басқа дайын беттер" : "Остальные готовые страницы"} ({preview.pages.length - 1})</summary>
      {expanded && preview.pages.slice(1).map(page => <figure key={page.pageNumber}>
        <img src={page.imageUrl} alt={`${title}. ${pageLabel} ${page.pageNumber}`} width={page.width} height={page.height} loading="lazy" decoding="async" style={{ display: "block", maxWidth: "100%", height: "auto" }} />
        <figcaption>{pageLabel} {page.pageNumber}{totalLabel}</figcaption>
      </figure>)}
    </details>}
  </section>;
}
