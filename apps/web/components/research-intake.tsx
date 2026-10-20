"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { z } from "zod";
import { useEffect, useRef, useState } from "react";
import type { SubmitEvent } from "react";
import type { ResearchRequestDetail, ResearchRequestSummary, ResearchRequestStatus } from "../../../packages/db/src/research-requests";
import { date, dictionary, href, label, type Language } from "../lib/i18n";
import { Icon } from "./document-ui";
import { ProjectResearchControls } from "./project-research-controls";

const requestLabels: Record<ResearchRequestStatus, string> = { queued: "В очереди", collecting: "Сбор материалов", analysing: "Обработка материалов", completed: "Завершено", partial: "Собрано частично", failed: "Ошибка", cancelled: "Остановлено" };
const sourceLabels: Record<string, string> = { queued: "В очереди", waiting: "Ожидает", collecting: "Сбор", running: "Сбор", completed: "Собрано", no_results: "Совпадений нет", needs_configuration: "Нужна настройка", needs_user_action: "Нужно действие", needs_authentication: "Нужен доступ", needs_account: "Нужен вход", failed: "Ошибка", error: "Ошибка", unavailable: "Недоступен", no_coverage: "Вне охвата", rate_limited: "Лимит запросов", unsupported: "Поиск не поддерживается", cancelled: "Остановлено", available: "Доступен", forbidden: "Доступ запрещён" };
const activeStatuses: Record<string, true> = { queued: true, collecting: true, analysing: true };
const pendingSources: Record<string, true> = { queued: true, waiting: true, collecting: true, running: true };

export function ResearchIntake({ csrf, initial, cities, lang, initialRequestId, canManage, managementOrigin }: { csrf: string; initial: ResearchRequestSummary[]; cities: { id: string; name: string }[]; lang: Language; initialRequestId?: string; canManage: boolean; managementOrigin?: string }) {
  const t = dictionary(lang);
  const router = useRouter();
  const [requests, setRequests] = useState(canManage ? initial : []);
  const [selectedId, setSelectedId] = useState(canManage ? initialRequestId || initial[0]?.id || "" : "");
  const [detail, setDetail] = useState<ResearchRequestDetail | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState("");
  const [loadError, setLoadError] = useState("");
  const [refresh, setRefresh] = useState(0);
  const [accepted, setAccepted] = useState(false);
  const postController = useRef<AbortController | null>(null);
  useEffect(() => () => postController.current?.abort(), []);
  useEffect(() => {
    if (!canManage || !selectedId) { setDetail(null); return; }
    let disposed = false;
    let timeout: number | undefined;
    let loading = false;
    const controller = new AbortController();
    setDetail(null); setLoadError("");
    const load = async () => {
      if (document.hidden || loading) return;
      loading = true;
      try {
        const response = await fetch(`/api/research/${encodeURIComponent(selectedId)}`, { cache: "no-store", signal: controller.signal });
        const body = await response.json() as ResearchRequestDetail & { error?: string };
        if (!response.ok) throw new Error(response.status === 401 ? "Сессия истекла. Войдите снова." : response.status === 403 ? "Нет доступа к поручению" : body.error ?? "Не удалось обновить поручение");
        if (disposed) return;
        setDetail(body); setAccepted(false); setLoadError("");
        setRequests(previous => previous.some(item => item.id === body.id) ? previous.map(item => item.id === body.id ? body : item) : [body, ...previous]);
        if (activeStatuses[body.status] || body.stopping) timeout = window.setTimeout(load, 1500);
      } catch (failure) {
        if (!disposed && !controller.signal.aborted) setLoadError(failure instanceof Error ? failure.message : "Не удалось обновить поручение");
      } finally { loading = false; }
    };
    const onVisibility = () => { if (!document.hidden) { clearTimeout(timeout); void load(); } else clearTimeout(timeout); };
    void load();
    document.addEventListener("visibilitychange", onVisibility);
    return () => { disposed = true; controller.abort(); clearTimeout(timeout); document.removeEventListener("visibilitychange", onVisibility); };
  }, [canManage, selectedId, refresh]);

  async function submit(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const controller = new AbortController(); postController.current = controller;
    setSubmitting(true); setError(""); setAccepted(false);
    try {
      const response = await fetch("/api/research", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name: String(form.get("name") ?? "").trim(), website: String(form.get("website") ?? "").trim() || undefined, cityId: String(form.get("cityId") ?? "") || undefined, knownFacts: String(form.get("knownFacts") ?? "").trim() || undefined, csrf }), signal: controller.signal });
      const parsed = z.object({ id: z.string().optional(), projectUrl: z.string().regex(/^\/projects\/[^/?#]+$/u).optional(), error: z.string().optional() }).safeParse(await response.json());
      if (!parsed.success) throw new Error("Не удалось прочитать подтверждение заявки.");
      const body = parsed.data;
      if (!response.ok || !body.id || !body.projectUrl) throw new Error(response.status === 401 ? "Сессия истекла. Войдите снова." : response.status === 403 ? "Нет доступа. Обновите страницу и войдите снова." : body.error ?? "Не удалось сохранить поручение");
      setAccepted(true);
      router.push(href(body.projectUrl, lang, { tab: "documents" }));
    } catch (failure) {
      if (!controller.signal.aborted) setError(failure instanceof Error ? failure.message : "Не удалось сохранить поручение");
    } finally { if (postController.current === controller) { postController.current = null; setSubmitting(false); } }
  }
  const selectedSummary = requests.find(item => item.id === selectedId);
  const selected = detail?.id === selectedId ? detail : null;
  const completedSources = selected?.sources.filter(source => !pendingSources[source.status]).length ?? 0;
  return <div className="agent-tasks-grid">
    <section><h2>{lang === "kz" ? "Жаңа тапсырма" : "Новое поручение"}</h2><form onSubmit={submit} className="admin-form"><label className="field"><span>{lang === "kz" ? "ЖК атауы" : "Название ЖК"}</span><input name="name" required minLength={2} maxLength={200} autoComplete="off" /></label><label className="field"><span>{lang === "kz" ? "ЖК сайты" : "Сайт ЖК"}</span><input name="website" type="url" maxLength={4096} placeholder="https://" /></label><label className="field"><span>{lang === "kz" ? "Қала" : "Город"}</span><select name="cityId" defaultValue=""><option value="">{lang === "kz" ? "Белсенді қала" : "Активный город"}</option>{cities.map(city => <option value={city.id} key={city.id}>{city.name}</option>)}</select></label><label className="field"><span>{lang === "kz" ? "Қосымша мәліметтер" : "Дополнительные сведения"}</span><textarea name="knownFacts" maxLength={8000} placeholder={lang === "kz" ? "Расталмаған мәліметтер: мекенжай, компания, сілтемелер" : "Неподтверждённые подсказки: адрес, компания, ссылки"} /></label><button type="submit" disabled={submitting}>{submitting ? (lang === "kz" ? "Жіберу" : "Отправляем") : (lang === "kz" ? "Зерттеуді тапсыру" : "Поручить исследование")}</button>{error && <p role="alert" className="notice error">{error}</p>}{accepted && <p role="status">{lang === "kz" ? "Тапсырма қабылданды" : "Поручение принято"}</p>}</form></section>
    {canManage && <section>
    <div className="card-heading"><h2>{lang === "kz" ? "Соңғы тапсырмалар" : "Последние поручения"}</h2><button className="text-button" type="button" onClick={async () => { try { const response = await fetch("/api/research", { cache: "no-store" }); if (!response.ok) throw new Error("Не удалось обновить список"); const body = await response.json() as { items: ResearchRequestSummary[] }; setRequests(body.items); setRefresh(value => value + 1); } catch (failure) { setLoadError(failure instanceof Error ? failure.message : "Не удалось обновить список"); } }}>{lang === "kz" ? "Жаңарту" : "Обновить"} ↻</button></div>
      {requests.length ? requests.map(request => <button className="agent-queue-row" type="button" aria-pressed={selectedId === request.id} data-active={selectedId === request.id} key={request.id} onClick={() => { setSelectedId(request.id); const address = new URL(window.location.href); address.searchParams.set("request", request.id); window.history.replaceState(null, "", address); }}><span className="row-heading"><span><strong>{request.name}</strong><small>{request.city}</small></span><span>{request.stopping ? (lang === "kz" ? "Тоқтатылуда" : "Останавливается") : lang === "kz" ? label(request.status, lang) : requestLabels[request.status]}<small>{date(request.createdAt, lang)}</small></span></span></button>) : <p className="muted">{lang === "kz" ? "Тапсырмалар әлі жоқ" : "Поручений пока нет"}</p>}
      {accepted && <p role="status">{lang === "kz" ? "Тапсырма қабылданды" : "Поручение принято"}</p>}
      {loadError && <p className="notice error" role="alert">{loadError} <button className="text-button" type="button" onClick={() => setRefresh(value => value + 1)}>{t.retry}</button></p>}
      {(selected || selectedSummary) && <section className="research-detail" aria-live="polite"><h2>{selected?.name ?? selectedSummary?.name}</h2><p className="eyebrow brand-color">{selected ? selected.stopping ? (lang === "kz" ? "Тоқтатылуда" : "Останавливается") : requestLabels[selected.status] : (lang === "kz" ? "Жүктеу" : "Загрузка сведений")}</p>{selected && <>
        <div className="actions">{selected.projectUrl && <Link href={selected.projectUrl}>{t.openProject} →</Link>}</div>
        {selected.projectId && <ProjectResearchControls canManage={canManage} managementUrl={managementOrigin ? new URL(href("/admin/objects", lang, { request: selected.id }), managementOrigin).href : undefined} csrf={csrf} projectId={selected.projectId} archived={!!selected.archivedAt} stopping={selected.stopping === true} returnTo={href("/admin/objects", lang, { request: selected.id })} lang={lang} />}
        {!!selected.sources.length && <><p className="eyebrow" style={{ marginTop: 24 }}>{lang === "kz" ? "Дереккөздер" : "Источники"}: {completedSources} {lang === "kz" ? "ішінен" : "из"} {selected.sources.length}</p><div className="agent-progress-track" role="progressbar" aria-label={lang === "kz" ? "Дереккөздерді тексеру" : "Проверка источников"} aria-valuemin={0} aria-valuemax={selected.sources.length} aria-valuenow={completedSources}><span style={{ transform: `scaleX(${completedSources / selected.sources.length})` }} /></div><ul className="research-sources">{selected.sources.map(source => <li key={source.id}><div><strong>{source.name}</strong><span>{sourceLabels[source.status] ?? source.status}{source.count > 0 ? ` — ${source.count}` : ""}</span></div>{source.error && <details><summary>{t.details}</summary><p>{source.error}</p></details>}</li>)}</ul></>}
        {selected.error && <p className="notice error">{selected.error}</p>}
        {!!selected.materials.length && <section style={{ marginTop: 36 }}><h3>{lang === "kz" ? "Табылған материалдар" : "Найденные материалы"} <small>{selected.materialCount}</small></h3>{selected.materials.map(material => <article className="research-material" key={material.id} data-reveal><Link className="source-row" href={href(`/materials/${encodeURIComponent(material.id)}`, lang)}><Icon name="document" /><div><strong>{material.title}</strong><small>{material.sourceName} — {date(material.observedAt, lang)}</small></div><Icon name="arrow" size={16} /></Link>{material.association === "candidate" && <p className="eyebrow">{lang === "kz" ? "Үміткер" : "Кандидат"}</p>}{material.readingStatus && <p className="muted">{lang === "kz" ? "Қысқаша сипаттама" : "Краткое описание"}: {material.readingStatus === "reviewed" ? (lang === "kz" ? "дайын" : "готово") : material.readingStatus === "partial" ? (lang === "kz" ? "толық емес" : "неполное") : (lang === "kz" ? "қолжетімсіз" : "недоступно")}</p>}{material.excerpt && <blockquote>{material.excerpt}</blockquote>}{material.url && <a href={material.url} target="_blank" rel="noreferrer">{t.original} ↗</a>}</article>)}</section>}
      </>}</section>}
    </section>}
  </div>;
}
