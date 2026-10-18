"use client";

import { useCallback, useEffect, useLayoutEffect, useRef, useState, type MouseEvent } from "react";
import type { CatalogResult, ProjectSummary } from "@saq/domain";
import type { Language } from "../lib/i18n";
import { catalogueLayout } from "../lib/catalogue-layout";
import { catalogueCardLocation, documentReturnLocation } from "../lib/catalogue-location";
import { CatalogueCard } from "./catalogue-card";
import type { UnseenUpdates } from "@saq/db";
import { trackProjectEntry } from "./project-return-link";

type FeedItem = ProjectSummary & { unseen?: UnseenUpdates; coverImage?: string | null; coverWidth?: number; coverHeight?: number };
type FeedPage = Omit<CatalogResult, "items"> & { items: FeedItem[] };

export function CatalogueFeed({ initial, lang, from }: { initial: FeedPage; lang: Language; from: string }) {
  const [items, setItems] = useState(initial.items);
  const [page, setPage] = useState(initial.page);
  const [hasMore, setHasMore] = useState(initial.page * initial.pageSize < initial.total);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(false);
  const [restorePage, setRestorePage] = useState(initial.page);
  const restoring = useRef<{ page: number; hash: string } | null>(null);
  const grid = useRef<HTMLDivElement>(null);
  const sentinel = useRef<HTMLDivElement>(null);
  const request = useRef<AbortController | null>(null);
  const seen = useRef(new Set(initial.items.map(item => item.id)));
  const loadedItems = useRef(items);
  loadedItems.current = items;
  useEffect(() => {
    const controller = new AbortController();
    const firstPage = new Map(initial.items.map(item => [item.id, item]));
    initial.items.forEach(item => seen.current.add(item.id));
    setHasMore(page * initial.pageSize < initial.total);
    setItems(previous => {
      const ids = new Set(previous.map(item => item.id));
      return [...previous.map(item => firstPage.get(item.id) ?? item), ...initial.items.filter(item => !ids.has(item.id))];
    });
    const remaining = loadedItems.current.filter(item => !firstPage.has(item.id)).map(item => item.id);
    // Merge fresh cards in place; keep loaded order, continuation cursor and scroll position intact.
    const refresh = async () => {
      for (let offset = 0; offset < remaining.length; offset += 100) {
        const url = new URL("/api/public/catalogue", window.location.origin);
        for (const id of remaining.slice(offset, offset + 100)) url.searchParams.append("unseenIds", id);
        const response = await fetch(url, { signal: controller.signal, cache: "no-store" });
        if (!response.ok) return;
        const { unseen } = await response.json() as { unseen: Record<string, UnseenUpdates> };
        if (controller.signal.aborted) return;
        setItems(previous => previous.map(item => Object.hasOwn(unseen, item.id) ? { ...item, unseen: unseen[item.id] } : item));
      }
    };
    void refresh().catch(() => {});
    return () => controller.abort();
  }, [initial]);

  const loadMore = useCallback(async () => {
    if (!hasMore || request.current) return;
    const controller = new AbortController();
    const origin = window.location.pathname + window.location.search;
    request.current = controller;
    setLoading(true);
    setError(false);
    try {
      const url = new URL("/api/public/catalogue", window.location.origin);
      url.search = new URL(from, window.location.origin).search;
      url.searchParams.delete("view");
      if (url.searchParams.get("regionId") === "all") url.searchParams.delete("regionId");
      url.searchParams.set("page", String(page + 1));
      url.searchParams.set("pageSize", String(initial.pageSize));
      url.searchParams.set("withImages", "true");
      const response = await fetch(url, { signal: controller.signal, cache: "no-store" });
      if (!response.ok) throw new Error("Catalogue unavailable");
      const next = await response.json() as FeedPage;
      if (controller.signal.aborted || window.location.pathname + window.location.search !== origin) return;
      const fresh = next.items.filter(item => {
        if (seen.current.has(item.id)) return false;
        seen.current.add(item.id);
        return true;
      });
      if (fresh.length) setItems(previous => [...previous, ...fresh]);
      setPage(next.page);
      setHasMore(next.items.length > 0 && next.page * next.pageSize < next.total);
      const location = new URL(window.location.href);
      location.searchParams.set("page", String(Math.max(next.page, restoring.current?.page ?? 1)));
      window.history.replaceState(window.history.state, "", location);
    } catch {
      if (!controller.signal.aborted) setError(true);
    } finally {
      if (request.current === controller) {
        request.current = null;
        if (!controller.signal.aborted) setLoading(false);
      }
    }
  }, [from, page, hasMore, initial.pageSize]);

  useLayoutEffect(() => {
    const restore = () => {
      const location = new URL(window.location.href);
      const requested = Number(location.searchParams.get("page"));
      const target = Number.isSafeInteger(requested) && requested > 0 ? requested : 1;
      restoring.current = location.hash.startsWith("#catalogue-") ? { page: target, hash: location.hash } : null;
      setRestorePage(target);
    };
    restore();
    window.addEventListener("popstate", restore);
    return () => window.removeEventListener("popstate", restore);
  }, []);

  useLayoutEffect(() => {
    const host = grid.current;
    if (!host) return;
    const cards = Array.from(host.children) as HTMLElement[];
    let frame = 0;
    const layout = () => {
      if (!host.clientWidth) return;
      const style = getComputedStyle(host);
      const columns = Number(style.getPropertyValue("--catalogue-columns")) || 1;
      const columnGap = Number.parseFloat(style.columnGap) || 0;
      const rowGap = Number.parseFloat(style.rowGap) || 0;
      const width = (host.clientWidth - columnGap * (columns - 1)) / columns;
      for (const card of cards) card.style.width = `${width}px`;
      const measured = catalogueLayout(cards.map(card => card.offsetHeight), columns, host.clientWidth, columnGap, rowGap);
      host.dataset.masonryReady = "true";
      cards.forEach((card, index) => {
        const position = measured.positions[index]!;
        card.style.left = `${position.left}px`;
        card.style.top = `${position.top}px`;
      });
      host.style.height = `${measured.height}px`;
      const target = restoring.current;
      if (target && (page >= target.page || !hasMore)) {
        let id: string;
        try { id = decodeURIComponent(target.hash.slice(1)); } catch { restoring.current = null; return; }
        (document.getElementById(id) ?? host).scrollIntoView({ block: "start", behavior: "instant" });
        restoring.current = null;
      }
    };
    layout();
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(() => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(layout);
    });
    observer?.observe(host);
    cards.forEach(card => observer?.observe(card));
    window.addEventListener("resize", layout);
    return () => {
      observer?.disconnect();
      cancelAnimationFrame(frame);
      window.removeEventListener("resize", layout);
    };
  }, [items, page, hasMore, restorePage]);

  useEffect(() => {
    if (page < restorePage && hasMore && !error) void loadMore();
  }, [page, restorePage, hasMore, error, loadMore]);

  function rememberCard(event: MouseEvent<HTMLDivElement>) {
    if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    const anchor = event.target instanceof Element ? event.target.closest("a[href]") : null;
    if (!(anchor instanceof HTMLAnchorElement) || anchor.target && anchor.target !== "_self") return;
    const destination = new URL(anchor.href, window.location.href);
    const card = anchor.closest<HTMLElement>(".catalogue-card");
    if (!card?.dataset.projectId || destination.origin !== window.location.origin || !documentReturnLocation(destination.pathname)) return;
    window.history.replaceState(window.history.state, "", catalogueCardLocation(from, card.dataset.projectId, page));
    trackProjectEntry(event);
  }

  useEffect(() => () => { request.current?.abort(); }, []);
  useEffect(() => {
    if (page < restorePage || !hasMore || error || !sentinel.current || typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver(entries => {
      if (entries.some(entry => entry.isIntersecting)) void loadMore();
    }, { rootMargin: "500px" });
    observer.observe(sentinel.current);
    return () => observer.disconnect();
  }, [hasMore, error, loadMore, page, restorePage]);

  return <>
    <div ref={grid} className="catalogue-grid" onClickCapture={rememberCard}>{items.map(item => <CatalogueCard key={item.id} project={item} unseen={item.unseen} image={item.coverImage} imageWidth={item.coverWidth} imageHeight={item.coverHeight} lang={lang} from={catalogueCardLocation(from, item.id, page)} />)}</div>
    <div ref={sentinel} className="catalogue-continuation">
      {error && <p role="alert">{lang === "kz" ? "Келесі нысандарды жүктеу мүмкін болмады. Ашылған карточкалар сақталды." : "Не удалось загрузить следующие ЖК. Уже открытые карточки сохранены."}</p>}
      {hasMore ? <button type="button" className="text-button" disabled={loading} onClick={() => void loadMore()}>{loading ? (lang === "kz" ? "Жүктелуде…" : "Загружаем…") : error ? (lang === "kz" ? "Қайта жүктеу" : "Повторить загрузку") : (lang === "kz" ? "Тағы көрсету" : "Показать ещё")}</button> : <p className="muted">{lang === "kz" ? "Табылған барлық нысандар көрсетілді" : "Все найденные ЖК показаны"}</p>}
    </div>
  </>;
}
