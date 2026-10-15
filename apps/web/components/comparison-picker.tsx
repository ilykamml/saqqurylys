"use client";

import { useState } from "react";
import { dictionary, type Language } from "../lib/i18n";

export function ComparisonPicker({ items, selected, lang, differences }: { items: { id: string; name: string; city: string }[]; selected: string[]; lang: Language; differences: boolean }) {
  const [ids, setIds] = useState(selected);
  const t = dictionary(lang);
  return <form method="get" action="/compare"><input type="hidden" name="lang" value={lang} />{differences && <input type="hidden" name="differences" value="true" />}<div className="select-list">{items.map(item => <label className="check" key={item.id}><input name="ids" type="checkbox" value={item.id} checked={ids.includes(item.id)} disabled={!ids.includes(item.id) && ids.length >= 4} onChange={event => setIds(previous => event.target.checked ? [...previous, item.id] : previous.filter(id => id !== item.id))} /><span>{item.name}<small style={{ display: "block" }}>{item.city}</small></span></label>)}</div><div className="actions" style={{ marginTop: 24 }}><button type="submit" disabled={ids.length < 2 || ids.length > 4}>{t.compareAdd}</button><small>{lang === "kz" ? "2–4 нысан" : "От двух до четырёх ЖК"} — {lang === "kz" ? "таңдалды" : "выбрано"} {ids.length}</small></div></form>;
}
