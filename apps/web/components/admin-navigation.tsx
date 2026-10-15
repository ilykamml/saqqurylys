"use client";

import { usePathname, useSearchParams } from "next/navigation";
import type { Role } from "@saq/domain";
import { dictionary, href, language } from "../lib/i18n";

export function AdminNavigation({ role }: { role: Role }) {
  const path = usePathname(); const lang = language(useSearchParams().get("lang") ?? undefined); const t = dictionary(lang);
  const links = [{ path: "/admin", label: t.adminTitle }, ...(role === "admin" ? [{ path: "/admin/regions", label: t.regions }, { path: "/admin/sources", label: t.sources }, { path: "/admin/objects", label: t.objects }] : []), { path: "/admin/materials", label: t.materials }, { path: "/admin/jobs", label: t.jobs }, { path: "/admin/signals", label: t.signals }, { path: "/admin/audit", label: t.audit }];
  return <nav className="admin-nav" aria-label={t.administration}>{links.map(link => <a key={link.path} href={href(link.path, lang)} aria-current={path === link.path ? "page" : undefined}>{link.label}</a>)}</nav>;
}
