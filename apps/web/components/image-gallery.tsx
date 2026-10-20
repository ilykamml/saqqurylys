"use client";

import { useEffect, useMemo, useRef, useState, ViewTransition } from "react";
import type { GalleryPage } from "../lib/gallery";
import { date, type Language } from "../lib/i18n";
import { Icon, ProjectCover } from "./document-ui";
import { moveIn } from "./motion";

const categoryLabels: Record<string, string> = { photo: "Фотография", photograph: "Фотография", construction: "Ход строительства", rendering: "Визуализация", render: "Визуализация", exterior: "Внешний вид", interior: "Интерьер", plan: "План", floor_plan: "Планировка", master_plan: "Генплан", other: "Изображение" };

export function ImageGallery({ projectId, name, initial, lang }: { projectId: string; name: string; initial: GalleryPage; lang: Language }) {
  const [more, setMore] = useState<{ projectId: string; page: number; items: GalleryPage["items"] } | null>(null);
  const data = useMemo(() => {
    if (!more || more.projectId !== projectId) return initial;
    const items = new Map(initial.items.map(item => [item.id, item]));
    for (const item of more.items) if (!items.has(item.id)) items.set(item.id, item);
    return { ...initial, page: Math.max(initial.page, more.page), items: [...items.values()] };
  }, [initial, more, projectId]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const stage = useRef<HTMLDivElement>(null);
  const image = useRef<HTMLImageElement>(null);
  const dialog = useRef<HTMLDialogElement>(null);
  const dialogThumbnails = useRef<HTMLDivElement>(null);
  const direction = useRef<"left" | "right">("right");
  const animateSelection = useRef(false);
  const publicImages = data.items.filter(item => item.publication === "public" && item.imageUrl);
  const sourceImages = data.items.filter(item => item.publication !== "public" || !item.imageUrl);
  const index = Math.max(0, publicImages.findIndex(item => item.id === selectedId));
  const selected = publicImages[index] ?? publicImages[0];
  const origin = selected?.origins[0];
  const canLoad = data.page * data.pageSize < data.total;
  useEffect(() => {
    if (dialog.current?.open) dialogThumbnails.current?.querySelector<HTMLButtonElement>('[aria-current="true"]')?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [index]);

  function choose(next: number) {
    if (!publicImages.length) return;
    const nextIndex = (next + publicImages.length) % publicImages.length;
    if (nextIndex === index) return;
    direction.current = next < index ? "left" : "right";
    animateSelection.current = true;
    setSelectedId(publicImages[nextIndex]!.id);
  }
  function imageLoaded(element: HTMLImageElement) {
    const isModalImage = element !== image.current;
    if (!animateSelection.current || isModalImage !== Boolean(dialog.current?.open)) return;
    animateSelection.current = false;
    moveIn(element, direction.current);
  }
  function open() {
    const modal = dialog.current;
    if (!modal) return;
    const from = stage.current?.getBoundingClientRect();
    modal.showModal();
    requestAnimationFrame(() => dialogThumbnails.current?.querySelector<HTMLButtonElement>('[aria-current="true"]')?.scrollIntoView({ block: "nearest", inline: "nearest" }));
    if (from && !window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
      const to = modal.getBoundingClientRect();
      modal.animate([{ transform: `translate(${from.left + from.width / 2 - to.left - to.width / 2}px, ${from.top + from.height / 2 - to.top - to.height / 2}px) scale(${from.width / to.width}, ${from.height / to.height})`, borderRadius: "4px" }, { transform: "translate(0) scale(1)", borderRadius: "4px" }], { duration: 360, easing: "cubic-bezier(.22,.75,.2,1)" });
    }
  }
  async function loadMore() {
    setLoading(true); setError("");
    try {
      const response = await fetch(`/api/images/${encodeURIComponent(projectId)}?page=${data.page + 1}&pageSize=${data.pageSize}`, { cache: "no-store" });
      if (!response.ok) throw new Error(lang === "kz" ? "Суреттерді жүктеу мүмкін болмады" : "Не удалось загрузить изображения");
      const result = await response.json() as Omit<GalleryPage, "unavailable">;
      setMore(previous => ({
        projectId, page: result.page,
        items: [...new Map([...(previous?.projectId === projectId ? previous.items : []), ...result.items].map(item => [item.id, item])).values()],
      }));
    } catch (failure) { setError(failure instanceof Error ? failure.message : "Изображения недоступны"); }
    finally { setLoading(false); }
  }
  const arrows = publicImages.length > 1 && <div className="gallery-arrows"><button type="button" className="icon-button" aria-label={lang === "kz" ? "Алдыңғы сурет" : "Предыдущее изображение"} onClick={() => choose(index - 1)}>‹</button><button type="button" className="icon-button" aria-label={lang === "kz" ? "Келесі сурет" : "Следующее изображение"} onClick={() => choose(index + 1)}>›</button></div>;
  const caption = selected && <div className="gallery-caption">{selected.category && <span>{categoryLabels[selected.category] ?? "Изображение"}</span>}{origin?.sourceUrl && <a href={origin.sourceUrl} target="_blank" rel="noreferrer">{origin.sourceName} ↗</a>}{origin?.observedAt && <time dateTime={origin.observedAt}>{lang === "kz" ? "Табылды" : "Найдено"} {date(origin.observedAt, lang)}</time>}</div>;
  const thumbnails = (all: boolean) => {
    const items = all ? publicImages : publicImages.slice(0, 5);
    return <div ref={all ? dialogThumbnails : undefined} className="gallery-thumbnails" aria-label={lang === "kz" ? "Суретті таңдау" : "Выбор изображения"}>{items.map((item, position) => <button type="button" key={item.id} aria-label={`${lang === "kz" ? "Сурет" : "Изображение"} ${position + 1}`} aria-current={index === position ? "true" : undefined} onClick={() => choose(position)}><img src={item.imageUrl!} alt="" loading="lazy" /></button>)}{!all && publicImages.length > 5 && <button type="button" className="gallery-all" onClick={open}>{lang === "kz" ? "Барлық суреттер" : "Все изображения"}<br />+{publicImages.length - 5}</button>}{all && canLoad && <button className="gallery-all" type="button" disabled={loading} onClick={loadMore}>{loading ? "Загрузка" : "Загрузить ещё"}</button>}</div>;
  };

  return <div className="gallery">
    <div className="gallery-stage" ref={stage} onKeyDown={event => { if (event.key === "ArrowLeft") { event.preventDefault(); choose(index - 1); } if (event.key === "ArrowRight") { event.preventDefault(); choose(index + 1); } }}>
      {selected ? <ViewTransition name={`project-cover-${projectId.replace(/[^a-zA-Z0-9_-]/g, "_")}`} default="none" share="project-morph"><img ref={image} className="gallery-image" src={selected.imageUrl!} alt={name} width={selected.width} height={selected.height} onLoad={event => imageLoaded(event.currentTarget)} onError={() => setError("Изображение недоступно")} /></ViewTransition> : <ProjectCover id={projectId} name={name} />}
      {selected && <><div className="gallery-overlay"><span className="gallery-count" aria-live="polite">{canLoad ? (lang === "kz" ? `${index + 1} / ${publicImages.length} жүктелген` : `${index + 1} из ${publicImages.length} загруженных`) : `${index + 1} ${lang === "kz" ? "сурет, барлығы" : "из"} ${publicImages.length}`}</span><button type="button" className="icon-button" aria-label={lang === "kz" ? "Суретті үлкейту" : "Открыть галерею"} onClick={open}><Icon name="expand" /></button></div>{arrows}</>}
    </div>
    {caption}{!!publicImages.length && thumbnails(false)}
    {!!sourceImages.length && <details className="map-geometry-details"><summary>{lang === "kz" ? "Дереккөздердегі суреттер" : "Изображения в источниках"} {sourceImages.length}</summary>{sourceImages.map(item => <p key={item.id}>{item.origins.map((source, position) => source.sourceUrl ? <a href={source.sourceUrl} target="_blank" rel="noreferrer" key={`${source.sourceId}-${position}`}>{source.sourceName} ↗</a> : <span key={`${source.sourceId}-${position}`}>{source.sourceName}</span>)}</p>)}</details>}
    {!publicImages.length && canLoad && <button className="text-button" type="button" disabled={loading} onClick={loadMore}>{loading ? "Загрузка" : "Другие изображения"} →</button>}
    {(error || initial.unavailable) && <p className="muted" role="status">{error || (lang === "kz" ? "Суреттер қолжетімсіз" : "Изображения недоступны")}</p>}
    <dialog ref={dialog} className="gallery-dialog" aria-label={name} onKeyDown={event => { if (event.key === "ArrowLeft") { event.preventDefault(); choose(index - 1); } if (event.key === "ArrowRight") { event.preventDefault(); choose(index + 1); } }}><div className="gallery-dialog-heading"><h2>{name}</h2><button type="button" className="icon-button secondary" onClick={() => dialog.current?.close()} aria-label={lang === "kz" ? "Галереяны жабу" : "Закрыть галерею"}><Icon name="close" /></button></div><div className="gallery-stage">{selected && <img key={selected.id} className="gallery-image" src={selected.imageUrl!} alt={name} onLoad={event => imageLoaded(event.currentTarget)} />}{arrows}</div>{caption}{thumbnails(true)}</dialog>
  </div>;
}
