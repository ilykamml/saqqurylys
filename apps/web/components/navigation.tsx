"use client";

import { useEffect } from "react";
import { usePathname, useSearchParams } from "next/navigation";
import { dictionary, href, language } from "../lib/i18n";

export function Navigation({ staff }: { staff: { name: string; csrf: string } | null }) {
  const pathname = usePathname();
  const search = useSearchParams();
  const lang = language(search.get("lang") ?? undefined);
  const t = dictionary(lang);
  useEffect(() => { document.documentElement.lang = lang === "kz" ? "kk" : "ru"; }, [lang]);
  const links = [{ path: "/", title: t.catalogue }, { path: "/compare", title: t.compare }, { path: "/admin", title: t.administration }];
  const alternate = new URLSearchParams(search.toString());
  alternate.set("lang", lang === "ru" ? "kz" : "ru");
  return <><a className="brand" href={href("/", lang)}>SAQ QURYLYS</a><nav aria-label={lang === "kz" ? "Негізгі мәзір" : "Основная навигация"}>{links.map(link => <a key={link.path} href={href(link.path, lang)} aria-current={(link.path === "/" ? pathname === "/" : pathname.startsWith(link.path)) ? "page" : undefined}>{link.title}</a>)}<a href={`${pathname}?${alternate}`} hrefLang={lang === "ru" ? "kk" : "ru"}>{lang === "ru" ? "Қазақша" : "Русский"}</a>{staff ? <form method="post" action="/api/auth/logout"><input name="csrf" type="hidden" value={staff.csrf} /><span className="staff-name">{staff.name}</span><button className="link-button" type="submit">{t.logout}</button></form> : <a href={href("/login", lang)}>{t.login}</a>}</nav></>;
}
