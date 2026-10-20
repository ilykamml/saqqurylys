"use client";

import { useCallback, useEffect, useState } from "react";
import type { Language } from "../lib/i18n";

type UpdateData = {
  configured?: boolean;
  reason?: string;
  error?: string;
  installed?: string | null;
  build?: string | null;
  previous?: string | null;
  failed?: string | null;
  state?: string;
  substate?: string;
  result?: string;
  exitStatus?: string | null;
  startedAt?: string | null;
  finishedAt?: string | null;
  journal?: string[];
  installed_sha?: string;
  main_sha?: string;
  changed?: string;
  accepted?: boolean;
};

export function AdminUpdates({ csrf, lang }: { csrf: string; lang: Language }) {
  const [data, setData] = useState<UpdateData | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const kz = lang === "kz";

  const refresh = useCallback(async () => {
    try {
      const response = await fetch("/api/admin/updates", { cache: "no-store" });
      const next = await response.json() as UpdateData;
      if (response.ok) setData(current => ({ ...current, ...next, main_sha: current?.main_sha, changed: current?.main_sha ? (current.main_sha !== next.installed ? "true" : "false") : current?.changed }));
    } catch { /* Keep the last known status while the network is unavailable. */ }
  }, []);

  useEffect(() => {
    void refresh();
    const timer = window.setInterval(() => { void refresh(); }, 4000);
    return () => window.clearInterval(timer);
  }, [refresh]);

  async function runAction(action: "check" | "install") {
    setBusy(true); setMessage("");
    try {
      const form = new FormData(); form.set("csrf", csrf); form.set("action", action);
      const response = await fetch("/api/admin/updates", { method: "POST", body: form });
      const result = await response.json() as UpdateData;
      if (!response.ok) throw new Error(result.error === "update_running" ? (kz ? "Жаңарту орындалып жатыр." : "Обновление уже выполняется.") : result.error === "failed_revision" ? (kz ? "Бұл main нұсқасы бұрын сәтсіз аяқталған; оны панель автоматты түрде қайталамайды." : "Эта ревизия main уже завершилась ошибкой; панель не повторяет её автоматически.") : (kz ? "Әрекет орындалмады." : "Не удалось выполнить действие."));
      if (action === "check") {
        setData(current => ({ ...current, configured: true, installed: result.installed_sha, main_sha: result.main_sha, changed: result.changed }));
        setMessage(result.changed === "true" ? (kz ? "main жаңартуы табылды." : "Найдено обновление main.") : (kz ? "main нұсқасы ағымдағы нұсқамен бірдей." : "Установленная версия совпадает с main."));
      } else {
        setMessage(kz ? "Қолмен жаңарту кезекке қойылды." : "Ручное обновление запущено.");
        await refresh();
      }
    } catch (error) {
      setMessage(error instanceof Error ? error.message : (kz ? "Әрекет орындалмады." : "Не удалось выполнить действие."));
    } finally { setBusy(false); }
  }

  const configured = data?.configured === true;
  const running = data?.state === "active" || data?.state === "activating" || data?.state === "reloading" || data?.state === "deactivating";
  const mainRevision = data?.main_sha;
  const installed = data?.installed ?? data?.installed_sha;
  const failure = data?.failed;
  const changed = mainRevision ? mainRevision !== installed : data?.changed === "true";

  return <section className="panel" aria-labelledby="admin-updates-heading">
    <h2 id="admin-updates-heading">{kz ? "Бағдарламаны жаңарту" : "Обновление программы"}</h2>
    <dl className="metadata">
      <div><dt>{kz ? "Орнатылған main" : "Установленный main"}</dt><dd><code>{configured ? installed ?? "—" : (kz ? "орнатылмаған" : "не настроено")}</code></dd></div>
      {configured && mainRevision && <div><dt>{kz ? "Тексерілген main" : "Проверенный main"}</dt><dd><code>{mainRevision}</code><span> — {changed ? (kz ? "жаңарту бар" : "есть обновление") : (kz ? "өзгеріс жоқ" : "изменений нет")}</span></dd></div>}
      {configured && data?.build && <div><dt>{kz ? "Жинақ нұсқасы" : "Сборка"}</dt><dd><code>{data.build}</code></dd></div>}
      <div><dt>{kz ? "Орындалу күйі" : "Состояние"}</dt><dd>{!configured ? (kz ? "қолжетімсіз" : "недоступно") : running ? (kz ? "Орындалып жатыр" : "Выполняется") : `${data?.state ?? "unknown"} — ${data?.substate ?? "unknown"}`}</dd></div>
      <div><dt>{kz ? "Соңғы нәтиже" : "Последний результат"}</dt><dd>{configured ? data?.result ?? "unknown" : (kz ? "қолжетімсіз" : "недоступно")}{configured && data?.exitStatus && data.exitStatus !== "0" ? ` (exit ${data.exitStatus})` : ""}</dd></div>
      {configured && failure && <div><dt>{kz ? "Сәтсіз нұсқа" : "Неудачная ревизия"}</dt><dd><code>{failure}</code></dd></div>}
      {configured && data?.finishedAt && <div><dt>{kz ? "Аяқталды" : "Завершено"}</dt><dd>{data.finishedAt}</dd></div>}
    </dl>
    <div className="actions">
      <button type="button" className="button secondary" disabled={busy || running || !configured} onClick={() => void runAction("check")}>{busy ? (kz ? "Күтіңіз…" : "Подождите…") : (kz ? "main нұсқасын тексеру" : "Проверить main")}</button>
      <button type="button" className="button" disabled={busy || running || !configured || !changed || mainRevision === failure} onClick={() => void runAction("install")}>{kz ? "Қолмен орнату" : "Установить вручную"}</button>
    </div>
    {!configured
      ? <p className="muted">{kz ? "Орнату сервері бапталмаған немесе бұл жергілікті әзірлеу ортасы. Тексеру мен орнату қолжетімсіз; жинақтау іске қосылмайды." : "Сервер обновлений не настроен или это локальная разработка. Проверка и установка недоступны; сборка не запускается."}</p>
      : <p className="muted">{kz ? "Жаңарту негізгі main тармағынан алынған тексерілген оқшауланған шығарылымды іске қосады. Қате іске қосылғаннан кейін нұсқаны автоматты түрде қайтаруға кепілдік жоқ." : "Используется штатная сборка отдельного релиза из main. При ошибке после переключения прежняя версия не возвращается автоматически; неработающий комплект сервисов останавливается."}</p>}
    {configured && mainRevision && mainRevision === failure && <p role="status" className="notice">{kz ? "Бұл main ревизиясы бұрын сәтсіз аяқталған. Қайта әрекет тек әкімшінің айқын retry командасымен орындалады." : "Эта ревизия main уже отмечена как неудачная. Повтор возможен только явной административной командой retry."}</p>}
    {message && <p role="status" className="notice">{message}</p>}
    {configured && data?.journal?.length ? <details><summary>{kz ? "Соңғы жаңарту журналы" : "Последние записи обновления"}</summary><pre>{data.journal.join("\n")}</pre></details> : null}
  </section>;
}
