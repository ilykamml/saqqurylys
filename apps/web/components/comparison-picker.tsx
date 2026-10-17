"use client";

import { useState } from "react";
import Link from "next/link";
import { dictionary, href, type Language } from "../lib/i18n";

export function ComparisonPicker({ items, selected, replaceId, lang, differences }: { items: { id: string; name: string; city: string }[]; selected: string[]; replaceId?: string; lang: Language; differences: boolean }) {
  const [ids, setIds] = useState(selected);
  const [replacement, setReplacement] = useState("");
  const t = dictionary(lang);
  const candidates = replaceId ? items.filter(item => !selected.includes(item.id)) : items;
  return <form method="get" action="/compare">
    <input type="hidden" name="lang" value={lang} />
    {differences && <input type="hidden" name="differences" value="true" />}
    {replaceId && selected.map(id => <input key={id} type="hidden" name="ids" value={id === replaceId ? replacement : id} />)}
    {replaceId && <p>{lang === "kz" ? "Ауыстырылатын ЖК" : "Заменяемый ЖК"}: <strong>{items.find(item => item.id === replaceId)?.name ?? replaceId}</strong>. {lang === "kz" ? "Қалған таңдау сақталады." : "Остальные выбранные ЖК сохраняются."}</p>}
    <div className="select-list">{candidates.map(item => <label className="check" key={item.id}>
      {replaceId ? <input type="radio" name="replacement" value={item.id} checked={replacement === item.id} onChange={() => setReplacement(item.id)} /> : <input name="ids" type="checkbox" value={item.id} checked={ids.includes(item.id)} disabled={!ids.includes(item.id) && ids.length >= 4} onChange={event => setIds(previous => event.target.checked ? [...previous, item.id] : previous.filter(id => id !== item.id))} />}
      <span>{item.name}<small style={{ display: "block" }}>{item.city}</small></span>
    </label>)}</div>
    {!candidates.length && <p className="muted">{lang === "kz" ? "ЖК табылмады. Іздеуді өзгертіңіз." : "ЖК не найдены. Измените поиск."}</p>}
    <div className="actions" style={{ marginTop: 24 }}>
      <button type="submit" disabled={replaceId ? !replacement : ids.length < 2 || ids.length > 4}>{replaceId ? (lang === "kz" ? "Ауыстыру" : "Заменить") : t.compareAdd}</button>
      {replaceId && <Link href={href("/compare", lang, { ids: selected.join(","), ...(differences ? { differences: "true" } : {}) })}>{lang === "kz" ? "Бас тарту" : "Отмена"}</Link>}
      <small>{lang === "kz" ? "2–4 нысан" : "От двух до четырёх ЖК"} — {lang === "kz" ? "таңдалды" : "выбрано"} {replaceId ? selected.length : ids.length}</small>
    </div>
  </form>;
}
