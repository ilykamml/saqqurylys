"use client";

import Link from "next/link";
import { usePathname, useSearchParams } from "next/navigation";
import type { Role } from "@saq/domain";
import { dictionary, href, language } from "../lib/i18n";

export function AdminNavigation({ role }: { role: Role }) {
  const path = usePathname(); const lang = language(useSearchParams().get("lang") ?? undefined); const t = dictionary(lang);
  const links = [{ path: "/admin", label: lang === "kz" ? "Шолу" : "Обзор" }, ...(role === "admin" ? [{ path: "/admin/objects", label: lang === "kz" ? "Тапсырмалар" : "Поручения" }] : []), { path: "/admin/jobs", label: lang === "kz" ? "Агент жұмысы" : "Работа агента" }, ...(role === "admin" ? [{ path: "/admin/regions", label: t.regions }, { path: "/admin/sources", label: t.sources }] : []), { path: "/work/materials", label: t.materials }, { path: "/work/signals", label: t.signals }, { path: "/research", label: lang === "kz" ? "Зерттеу" : "Исследование" }, { path: "/admin/audit", label: lang === "kz" ? "Өзгерістер" : "Изменения" }];
  return <nav className="admin-nav" aria-label={t.administration}>{links.map(link => <Link key={link.path} href={href(link.path, lang)} aria-current={path === link.path ? "page" : undefined}>{link.label}</Link>)}</nav>;
}
