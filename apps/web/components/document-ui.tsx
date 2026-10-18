import Link from "next/link";
import { ViewTransition, type ReactNode } from "react";
import type { Material } from "@saq/domain";
import { date, dictionary, href, label, type Language } from "../lib/i18n";
import { MATERIAL_CATEGORIES, materialCategory, materialCategoryTitle } from "../lib/material-category";

export function Icon({ name, size = 18 }: { name: "search" | "grid" | "map" | "document" | "arrow" | "expand" | "chevron" | "close" | "sort"; size?: number }) {
  const paths: Record<string, ReactNode> = {
    search: <><circle cx="10.5" cy="10.5" r="6.5" /><path d="m16 16 4.5 4.5" /></>,
    grid: <><rect x="3" y="3" width="7" height="7" rx="1" /><rect x="14" y="3" width="7" height="7" rx="1" /><rect x="3" y="14" width="7" height="7" rx="1" /><rect x="14" y="14" width="7" height="7" rx="1" /></>,
    map: <><path d="m3 5 6-2 6 2 6-2v16l-6 2-6-2-6 2V5Z" /><path d="M9 3v16M15 5v16" /></>,
    document: <><path d="M14 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9Z" /><path d="M14 3v6h6M8 13h8M8 17h6" /></>,
    arrow: <><path d="M5 19 19 5M7 5h12v12" /></>,
    expand: <><path d="M14 3h7v7M10 21H3v-7M21 3l-7 7M3 21l7-7" /></>,
    chevron: <path d="m9 5 7 7-7 7" />,
    close: <path d="m6 6 12 12M18 6 6 18" />,
    sort: <><path d="m3 16 4 4 4-4M7 20V4M11 4h10M11 8h7M11 12h4" /></>,
  };
  return <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">{paths[name]}</svg>;
}

export function BackLink({ children, to }: { children: ReactNode; to: string }) {
  return <Link className="back-link" href={to}>← {children}</Link>;
}

export function DetailNavigation({ links }: { links: { href: string; label: string; current?: boolean }[] }) {
  return <nav className="detail-nav" aria-label="Разделы страницы">{links.map(link => link.href.includes("#")
    ? <a key={link.href} href={link.href} aria-current={link.current ? "page" : undefined}>{link.label}</a>
    : <Link key={link.href} href={link.href} aria-current={link.current ? "page" : undefined}>{link.label}</Link>)}</nav>;
}

export function ProjectCover({ id, name, src, className = "", transition = true }: { id: string; name: string; src?: string | null; className?: string; transition?: boolean }) {
  const cover = <div className={`project-cover ${src ? "" : "project-cover-empty"} ${className}`}>
    {src ? <img src={src} alt={name} loading="lazy" decoding="async" /> : <div className="cover-unavailable"><Icon name="grid" size={28} /><span>Изображения пока не опубликованы</span></div>}
  </div>;
  return transition ? <ViewTransition name={`project-cover-${id.replace(/[^a-zA-Z0-9_-]/g, "_")}`} default="none" share="project-morph">{cover}</ViewTransition> : cover;
}

export function SourceList({ materials, lang, versions, from, materialStatusLabels }: { materials: Material[]; lang: Language; versions?: string[]; from?: string; materialStatusLabels?: Readonly<Record<string, string>> }) {
  const t = dictionary(lang);
  if (!materials.length) return <p className="muted">{t.noEntries}</p>;
  const entries = materials.map(material => {
    const version = material.versions.find(item => versions?.includes(item.sourceVersionId)) ?? material.versions.find(item => item.id === material.currentVersionId);
    return { material, version, category: materialCategory(material, version) };
  });
  return <div className="source-groups">{MATERIAL_CATEGORIES.map(category => {
    const group = entries.filter(entry => entry.category === category);
    if (!group.length) return null;
    return <section key={category} data-material-category={category}><h3>{materialCategoryTitle(category, lang)}</h3><div className="source-list">{group.map(({ material, version }) =>
      <Link className="source-row" key={material.id} href={href(`/materials/${encodeURIComponent(material.id)}`, lang, { ...(version && versions ? { version: version.id } : {}), ...(from ? { from } : {}) })}>
        <Icon name={category === "document" ? "document" : category === "observation" ? "map" : "arrow"} size={22} /><div><strong>{version?.title ?? material.title}</strong><small>{material.sourceName}{version?.publishedAt.value && <span> — {date(version.publishedAt.value, lang, version.publishedAt.timezone)}</span>}{!version?.publishedAt.value && version?.sourceCreatedAt.value && <span> — {date(version.sourceCreatedAt.value, lang, version.sourceCreatedAt.timezone)}</span>}{materialStatusLabels?.[material.id] && <span title={materialStatusLabels[material.id]}> — {materialStatusLabels[material.id]}</span>}</small></div><Icon name="arrow" size={18} />
      </Link>
    )}</div></section>;
  })}</div>;
}

export function Score({ value, zone, unknownCount = 0, lang }: { value: number | null; zone?: string | null; unknownCount?: number; lang: Language }) {
  const insufficient = (value === 0 || value === null) && unknownCount >= 6;
  return <div className={`priority priority-${insufficient ? "unknown" : zone ?? "unknown"}`}><strong>{insufficient ? "—" : value ?? "—"}</strong><span>{insufficient ? (lang === "kz" ? <>Мәлімет<br />жеткіліксіз</> : <>Недостаточно<br />данных</>) : (lang === "kz" ? <>Тексеру<br />басымдығы</> : <>Приоритет<br />проверки</>)}</span></div>;
}

export function DocumentContents({ groups, statements, lang }: { groups: { label: string; text: string }[]; statements: string[]; lang: Language }) {
  if (!groups.length && !statements.length) return null;
  return <section className="document-reading" aria-label={lang === "kz" ? "Сақталған материалдың мазмұны" : "Содержание сохранённого материала"}>
    {groups.map((group, index) => <section key={index}><h2>{group.label}</h2><p className="preserve-lines">{group.text}</p></section>)}
    {!!statements.length && (groups.length
      ? <details><summary>{lang === "kz" ? "Оқудан бөлінген мәліметтер" : "Сведения, выделенные при чтении"}</summary><ul>{statements.map((text, index) => <li key={index}>{text}</li>)}</ul></details>
      : <section><h2>{lang === "kz" ? "Оқудан бөлінген мәліметтер" : "Сведения, выделенные при чтении"}</h2><ul>{statements.map((text, index) => <li key={index}>{text}</li>)}</ul></section>)}
  </section>;
}
