"use client";

import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { Metadata } from "@saq/ui";
import type { ActivityItem } from "../lib/agent-activity";
import { date, dictionary, label, type Language } from "../lib/i18n";
import { moveIn } from "./motion";

const categoryLabels: Record<string, string> = { collection: "Сбор", project: "ЖК", report: "Отчёты", change: "Изменения", error: "Ошибки" };
export function AgentActivity({ items, lang }: { items: ActivityItem[]; lang: Language }) {
  const t = dictionary(lang);
  const [category, setCategory] = useState("");
  const [query, setQuery] = useState("");
  const [performer, setPerformer] = useState("");
  const [state, setState] = useState("");
  const [period, setPeriod] = useState(0);
  const [selectedId, setSelectedId] = useState(items[0]?.id ?? "");
  const panel = useRef<HTMLElement>(null);
  const visible = items.filter(item => (!category || item.category === category) && (!query || `${item.name} ${item.scope} ${item.code}`.toLocaleLowerCase("ru").includes(query.toLocaleLowerCase("ru"))) && (!performer || item.performer === performer) && (!state || item.state === state) && (!period || Date.now() - new Date(item.at).valueOf() <= period * 86400000));
  const selected = visible.find(item => item.id === selectedId) ?? visible[0];
  useEffect(() => { moveIn(panel.current, "right"); }, [selected?.id]);
  return <>
    <div className="card-heading" style={{ marginBottom: 24 }}><h2>{lang === "kz" ? "Жұмыс журналы" : "Журнал работы"}</h2><label><span className="visually-hidden">{t.period}</span><select value={period} onChange={event => setPeriod(Number(event.target.value))}><option value={0}>{lang === "kz" ? "Барлық кезең" : "Весь период"}</option><option value={1}>{lang === "kz" ? "Соңғы тәулік" : "Последние сутки"}</option><option value={7}>{lang === "kz" ? "7 күн" : "7 дней"}</option><option value={30}>{lang === "kz" ? "30 күн" : "30 дней"}</option></select></label></div>
    <div className="agent-activity-layout"><div><nav className="comparison-controls" aria-label={lang === "kz" ? "Оқиға түрі" : "Тип события"}><button className="text-button" aria-pressed={!category} onClick={() => setCategory("")}>{lang === "kz" ? "Барлық оқиғалар" : "Все события"}</button>{[...new Set(items.map(item => item.category))].map(value => <button className="text-button" key={value} aria-pressed={category === value} onClick={() => setCategory(value)}>{lang === "kz" ? label(value, lang) : categoryLabels[value]}</button>)}</nav>
      <div className="agent-activity-filters"><label className="field"><span className="visually-hidden">{t.search}</span><input type="search" placeholder={lang === "kz" ? "ЖК, дереккөз немесе скрипт" : "ЖК, источник или скрипт"} value={query} onChange={event => setQuery(event.target.value)} /></label><label className="field"><span className="visually-hidden">{t.actor}</span><select value={performer} onChange={event => setPerformer(event.target.value)}><option value="">{lang === "kz" ? "Барлық орындаушылар" : "Все исполнители"}</option>{[...new Set(items.map(item => item.performer))].map(value => <option value={value} key={value}>{value === "system" ? "Сервис" : label(value, lang)}</option>)}</select></label><label className="field"><span className="visually-hidden">{t.state}</span><select value={state} onChange={event => setState(event.target.value)}><option value="">{lang === "kz" ? "Барлық күйлер" : "Все состояния"}</option>{[...new Set(items.map(item => item.state))].map(value => <option value={value} key={value}>{value === "recorded" ? (lang === "kz" ? "Тіркелді" : "Зафиксировано") : label(value === "completed" ? "completed_job" : value, lang)}</option>)}</select></label></div>
      {visible.length ? <div className="table-scroll"><table className="agent-activity-table"><thead><tr><th>{t.time}</th><th>{t.action}</th><th>{lang === "kz" ? "ЖК немесе дереккөз" : "ЖК или источник"}</th><th>{lang === "kz" ? "Өзгеріс" : "Изменение"}</th><th>{lang === "kz" ? "Орындаушы" : "Исполнитель"}</th></tr></thead><tbody>{visible.map(item => <tr key={item.id} data-selected={selected?.id === item.id}><td><time dateTime={item.at}>{date(item.at, lang)}</time></td><td><button type="button" className="text-button event-action" onClick={() => setSelectedId(item.id)} aria-expanded={selected?.id === item.id} aria-controls="selected-agent-event">{item.action}</button></td><td><strong>{item.name}</strong><small>{item.scope}</small></td><td>{item.message}</td><td>{item.actor}<small><code>{item.code}</code></small></td></tr>)}</tbody></table></div> : <p className="muted">{t.noEntries}</p>}
    </div>{selected && <aside className="selected-event" id="selected-agent-event" ref={panel}><p className="eyebrow brand-color">{selected.action}</p><h2>{selected.name}</h2><p>{selected.message}</p>{selected.progress !== undefined && <><p className="eyebrow">{t.progress} {selected.progress}%</p><div className="agent-progress-track"><span style={{ transform: `scaleX(${Math.min(100, Math.max(0, selected.progress)) / 100})` }} /></div></>}<Metadata rows={[{ label: t.time, value: date(selected.at, lang) }, { label: t.actor, value: selected.actor }, { label: lang === "kz" ? "Операция" : "Операция", value: selected.code }]} /><div className="actions">{selected.subjectHref && <Link href={selected.subjectHref}>{t.related} →</Link>}{selected.jobHref && <Link className="button" href={selected.jobHref}>{lang === "kz" ? "Іске қосу және журнал" : "Запуск и журнал"} →</Link>}</div></aside>}</div>
  </>;
}
