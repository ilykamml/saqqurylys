"use client";

import { useEffect, useRef, useState } from "react";
import { Metadata } from "@saq/ui";
import type { NeighborhoodCategory, ProjectNeighborhood } from "@saq/db";
import { date, type Language } from "../lib/i18n";
import { NeighborhoodIcon, ProjectMap, type ProjectMapItem } from "./project-map";
import { moveIn } from "./motion";
import photoStyles from "./institution-photo.module.css";

const categoryLabels: Record<NeighborhoodCategory, [string, string]> = { school: ["Школы", "Мектептер"], hospital: ["Больницы", "Ауруханалар"], social_construction: ["Социальное строительство", "Әлеуметтік құрылыс"] };
const genericNames: Record<string, true> = { "Государственная школа": true, "Частная школа": true, "Государственная больница": true, "Социальное строительство": true };
const technicalDetails: Record<string, true> = { "Набор данных": true, "Версия набора": true, "Повторные строки": true, "Дата публикации строки (ISO)": true };
export function ProjectNeighborhood({ items, data, lang, styleUrl }: { items: ProjectMapItem[]; data: ProjectNeighborhood | null; lang: Language; styleUrl?: string }) {
  const [category, setCategory] = useState<NeighborhoodCategory>(data?.groups.find(group => group.places.length)?.category ?? data?.groups[0]?.category ?? "school");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [expanded, setExpanded] = useState(false);
  const [failedPhoto, setFailedPhoto] = useState<string | null>(null);
  const detail = useRef<HTMLElement>(null);
  const group = data?.groups.find(item => item.category === category);
  const selected = group?.places.find(place => place.id === selectedId);
  const hasCoordinates = items.some(item => item.point || item.geometries.length) || !!data?.groups.some(item => item.places.some(place => place.point));
  const collected = data?.groups.some(item => item.status !== "not_collected");
  const sourceScope = [...new Set(group?.places.flatMap(place => typeof place.details["Охват"] === "string" ? [place.details["Охват"]] : []) ?? [])].join(", ");
  const sources = [...new Map(group?.places.map(place => [place.sourceUrl, { url: place.sourceUrl, name: place.sourceName }]) ?? []).values()];
  const selectedFacts = Object.entries(selected?.details ?? {}).filter(([key]) => !technicalDetails[key]);
  const selectedProvenance = Object.entries(selected?.details ?? {}).filter(([key]) => technicalDetails[key]);
  useEffect(() => { if (selected) moveIn(detail.current, "right"); }, [selected?.id]);
  return <section id="location" className="panel neighborhood-section"><div className="card-heading"><h2>{data ? (lang === "kz" ? "Аудан" : "Район") : (lang === "kz" ? "Орналасуы" : "Расположение")}</h2>{data?.center && !!group?.places.length && group.places.every(place => place.distanceMeters !== null) ? <span className="muted">Радиус {data.radiusMeters < 1000 ? `${data.radiusMeters} м` : `${data.radiusMeters / 1000} км`}</span> : sourceScope ? <span className="muted">{sourceScope}</span> : null}</div>
    {data && collected && <nav className="neighborhood-categories" aria-label={lang === "kz" ? "Аудандағы нысандар" : "Объекты района"}>{data.groups.map(item => <button type="button" className="text-button" key={item.category} aria-pressed={category === item.category} data-category={item.category} onClick={() => { setCategory(item.category); setSelectedId(null); setExpanded(false); }}><NeighborhoodIcon category={item.category} />{categoryLabels[item.category][lang === "kz" ? 1 : 0]}{item.status === "available" && <span className="muted">{item.places.length}</span>}</button>)}</nav>}
    {hasCoordinates ? <ProjectMap items={items} lang={lang} styleUrl={styleUrl} neighborhood={data} neighborhoodCategory={collected ? category : undefined} selectedPlaceId={selectedId} onPlaceSelect={setSelectedId} /> : !collected && <p className="muted">{lang === "kz" ? "Координаттар анықталмаған" : "Координаты не установлены"}</p>}
    {data && !collected && <p className="muted neighborhood-empty">{lang === "kz" ? "Аудан туралы мәлімет әлі жиналмаған" : "Сведения об окружении ещё не собраны"}</p>}
    {group && collected && <div className="neighborhood-results" data-category={category}>
      {group.updatedAt && <p className="neighborhood-collected muted">{lang === "kz" ? "Жиналды" : "Собрано"} {date(group.updatedAt, lang)}</p>}
      {group.places.length ? <>
        <div className={`neighborhood-content ${selected ? "has-selection" : ""}`}>
          <div>
            <div className="neighborhood-list">{(expanded ? group.places : group.places.slice(0, 6)).map(place => {
              // Generic publisher labels are types, not institution names.
              // A real address distinguishes these rows without inventing a name.
              const addressFirst = genericNames[place.name] && !!place.address;
              return <article key={place.id} className="neighborhood-place" data-selected={selected?.id === place.id}>
                <button type="button" className="neighborhood-place-button" aria-pressed={selected?.id === place.id} aria-controls={selected ? "selected-neighborhood-place" : undefined} onClick={() => setSelectedId(place.id)}>
                  <span className="neighborhood-place-icon"><NeighborhoodIcon category={place.category} /></span>
                  <span className="neighborhood-place-copy"><strong>{addressFirst ? place.address : place.name}</strong>{(addressFirst || place.address) && <small>{addressFirst ? place.name : place.address}</small>}</span>
                  {place.distanceMeters !== null && <span className="neighborhood-distance">{place.distanceMeters < 1000 ? `${Math.round(place.distanceMeters)} м` : `${(place.distanceMeters / 1000).toLocaleString(lang === "kz" ? "kk" : "ru", { maximumFractionDigits: 1 })} км`}</span>}
                </button>
              </article>;
            })}</div>
            {group.places.length > 6 && <button type="button" className="text-button" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>{expanded ? (lang === "kz" ? "Жию" : "Свернуть") : `${lang === "kz" ? "Барлық нысандар" : "Все объекты"} ${group.places.length}`} {expanded ? "↑" : "↓"}</button>}
          </div>
          {selected && <aside className="neighborhood-detail" ref={detail} id="selected-neighborhood-place" aria-label={lang === "kz" ? "Таңдалған нысан" : "Выбранный объект"}>
            <div className="card-heading"><h3>{genericNames[selected.name] && selected.address ? selected.address : selected.name}</h3><button className="text-button" type="button" aria-label={lang === "kz" ? "Жабу" : "Закрыть"} onClick={() => setSelectedId(null)}>×</button></div>
            {(selected.address || genericNames[selected.name]) && <p className="muted">{genericNames[selected.name] ? selected.name : selected.address}</p>}
            {selected.photo && <figure className={photoStyles.photo}>
              {selected.photo.publication === "external" && failedPhoto !== selected.photo.url && <img className={photoStyles.image} src={selected.photo.url} alt={`${lang === "kz" ? "Дереккөздегі сурет" : "Изображение из источника"}: ${selected.photo.sourceName}`} loading="lazy" decoding="async" referrerPolicy="no-referrer" onError={() => setFailedPhoto(selected.photo!.url)} />}
              <figcaption className={photoStyles.caption}>
                <a href={selected.photo.sourceUrl} target="_blank" rel="noreferrer">{lang === "kz" ? "Дереккөздегі сурет" : "Изображение в источнике"}: {selected.photo.sourceName} ↗</a>
                <small>{lang === "kz" ? "Авторлық құқық дереккөзде сақталады; көшіруге лицензия анықталмаған." : selected.photo.rights.note}</small>
                <details><summary>{lang === "kz" ? "Нысанмен сәйкестендіру" : "Основание сопоставления"}</summary><p>{selected.photo.identityEvidence.address.quote}</p><small>{lang === "kz" ? "Қала мен нақты мекенжай бойынша бағдарламалық сәйкестендіру; атаудың өзі жеткіліксіз." : "Программное сопоставление по городу и точному адресу; одного названия недостаточно."}</small></details>
              </figcaption>
            </figure>}
            <Metadata rows={selectedFacts.map(([key, value]) => ({ label: key, value }))} />
            <a href={selected.sourceUrl} target="_blank" rel="noreferrer">{selected.sourceName} ↗</a>
            <p className="muted">{lang === "kz" ? "Жиналды" : "Собрано"} {date(selected.observedAt, lang)}{selected.sourceUpdatedAt && <><br />{lang === "kz" ? "Деректер жиыны жаңартылды" : "Набор данных обновлён"} {date(selected.sourceUpdatedAt, lang)}</>}</p>
            {!!selectedProvenance.length && <details className="neighborhood-provenance"><summary>{lang === "kz" ? "Дереккөз туралы" : "О данных источника"}</summary><Metadata rows={selectedProvenance.map(([key, value]) => ({ label: key, value }))} /></details>}
          </aside>}
        </div>
        <div className="neighborhood-sources"><span>{lang === "kz" ? "Дереккөздер" : "Источники"}:</span>{sources.map(source => <a key={source.url} href={source.url} target="_blank" rel="noreferrer">{source.name} ↗</a>)}</div>
      </> : <p className="muted">{group.status === "unavailable" ? (lang === "kz" ? "Деректер қолжетімсіз" : "Данные недоступны") : group.status === "not_collected" ? (lang === "kz" ? "Мәлімет әлі жиналмаған" : "Сведения ещё не собраны") : (lang === "kz" ? "Алынған деректерде нысандар жоқ" : "В полученных данных объектов нет")}</p>}
    </div>}
  </section>;
}
