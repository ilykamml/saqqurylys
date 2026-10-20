"use client";

import { useState } from "react";

interface ExportMatch {
  exportId: string;
  projectName: string;
  projectId: string;
  reportId: string | null;
  reportVersion: number | null;
  authorName: string;
  authorRole: "admin" | "analyst";
  exportedAt: string;
}
interface VerificationResult { valid: true; matches: ExportMatch[] }

const NOT_RECOGNISED = "Документ не признаётся отчётом SAQ QURYLYS";

export function PdfVerification({ csrf }: { csrf: string }) {
  const [file, setFile] = useState<File | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [result, setResult] = useState<VerificationResult | null>(null);

  async function verify(event: { preventDefault(): void }) {
    event.preventDefault();
    if (!file) return;
    setBusy(true);
    setError("");
    setResult(null);
    try {
      const response = await fetch("/api/pdf-verification", {
        method: "POST",
        headers: { "Content-Type": "application/pdf", "X-CSRF-Token": csrf },
        body: file,
        credentials: "same-origin",
      });
      const data = await response.json() as { error?: string; valid?: boolean; matches?: ExportMatch[] };
      if (!response.ok) throw new Error(data.error || "Не удалось проверить документ. Повторите попытку позже.");
      if (data.valid !== true) {
        setError(NOT_RECOGNISED);
        return;
      }
      setResult({ valid: true, matches: data.matches ?? [] });
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Не удалось проверить документ. Повторите попытку позже.");
    } finally {
      setBusy(false);
    }
  }

  return <section className="panel" aria-labelledby="pdf-verification-title">
    <h2 id="pdf-verification-title">Загрузить PDF для проверки</h2>
    <p>Файл проверяется в сервисе по цифровой подписи и реестру экспортов. Он не остаётся в хранилище и не передаётся внешним сервисам.</p>
    <form onSubmit={verify}>
      <label htmlFor="pdf-verification-file">PDF-файл</label>
      <input id="pdf-verification-file" type="file" accept="application/pdf,.pdf" onChange={event => {
        setFile(event.currentTarget.files?.[0] ?? null);
        setError("");
        setResult(null);
      }} />
      {file && <p className="muted">{file.name} — {(file.size / (1024 * 1024)).toFixed(1)} МБ (максимум 25 МБ)</p>}
      <button type="submit" disabled={!file || busy}>{busy ? "Проверяем…" : "Проверить PDF"}</button>
    </form>
    {error && <div className="panel" role="alert"><h3>{error === NOT_RECOGNISED ? NOT_RECOGNISED : "Проверка не выполнена"}</h3>{error !== NOT_RECOGNISED && <p>{error}</p>}</div>}
    {result && <section aria-live="polite">
      <h3>Подпись подтверждена: документ не изменён после подписания.</h3>
      {result.matches.length ? result.matches.map((match, index) => <article key={`${match.projectId}-${match.exportedAt}-${index}`}>
        <h4>{match.projectName}</h4>
        <dl>
          <dt>Экспорт выполнил</dt><dd>{match.authorName} ({match.authorRole === "admin" ? "администратор" : "аналитик"})</dd>
          <dt>Время экспорта</dt><dd><time dateTime={match.exportedAt}>{new Intl.DateTimeFormat("ru-RU", { dateStyle: "long", timeStyle: "short", timeZone: "Asia/Almaty" }).format(new Date(match.exportedAt))}</time></dd>
          <dt>Объект</dt><dd>{match.projectName} ({match.projectId})</dd>
          <dt>Идентификатор экспорта</dt><dd>{match.exportId}</dd>
          <dt>Версия отчёта</dt><dd>{match.reportId ? `${match.reportVersion ?? "—"} (${match.reportId})` : "На момент экспорта сохранённой версии отчёта не было"}</dd>
        </dl>
      </article>) : <><p>Совпадение с зарегистрированными экспортами не найдено</p><p className="muted">Подпись проверена, но этот экспорт отсутствует в реестре; старые экспорты могут быть не зарегистрированы.</p></>}
    </section>}
  </section>;
}
