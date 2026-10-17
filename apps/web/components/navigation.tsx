"use client";

import Link from "next/link";
import { useEffect } from "react";
import { usePathname, useSearchParams } from "next/navigation";
import { dictionary, href, language } from "../lib/i18n";
import { trackMaterialEntry } from "./material-return-link";
import { catalogueOrigin } from "../lib/catalogue-location";

export function Navigation({ staff, adminHost }: { staff: { name: string; csrf: string } | null; adminHost: boolean }) {
  const pathname = usePathname();
  const search = useSearchParams();
  const lang = language(search.get("lang") ?? undefined);
  const t = dictionary(lang);
  useEffect(() => { document.documentElement.lang = lang === "kz" ? "kk" : "ru"; }, [lang]);
  useEffect(() => {
    document.addEventListener("click", trackMaterialEntry, true);
    return () => document.removeEventListener("click", trackMaterialEntry, true);
  }, []);
  const admin = adminHost && pathname.startsWith("/admin");
  const links = admin
    ? [{ path: "/admin/jobs", title: lang === "kz" ? "Агент жұмысы" : "Работа агента" }, { path: "/admin/objects", title: lang === "kz" ? "Тапсырмалар" : "Поручения" }]
    : [{ path: "/", title: lang === "kz" ? "Тұрғын үй кешендері" : "Жилые комплексы" }, { path: "/methodology", title: lang === "kz" ? "Әдістеме" : "Методика" }, ...(adminHost ? [{ path: "/demo", title: lang === "kz" ? "Дереккөздерден іздеу" : "Поиск по источникам" }] : [])];
  if (staff) links.push({ path: "/work/materials", title: t.materials }, { path: "/work/signals", title: t.signals }, { path: "/research", title: lang === "kz" ? "Зерттеу" : "Исследование" });
  const alternate = new URLSearchParams(search.toString());
  alternate.set("lang", lang === "ru" ? "kz" : "ru");
  const catalogue = new URL(pathname === "/" ? `/?${search}` : catalogueOrigin(search.get("from") ?? "") ?? "/", "https://catalogue.invalid");
  catalogue.searchParams.set("lang", lang);
  const catalogueHref = `${catalogue.pathname}${catalogue.search}${catalogue.hash}`;
  return <><Link className="brand" href={adminHost ? href("/", lang) : catalogueHref} aria-label="Saq Qurylys — главная"><img src="/identity/saq-qurylys-mark.svg" alt="" width={42} height={42} /><span>saq qurylys</span></Link><nav className="primary-nav" aria-label={lang === "kz" ? "Негізгі мәзір" : "Основная навигация"}>{links.map(link => <Link key={link.path} href={link.path === "/" && !adminHost ? catalogueHref : href(link.path, lang, adminHost && link.path === "/" ? { view: "catalogue" } : undefined)} aria-current={(link.path === "/" ? pathname === "/" || pathname.startsWith("/projects") || pathname.startsWith("/companies") : pathname.startsWith(link.path)) ? "page" : undefined}>{link.title}</Link>)}</nav><div className="header-tools"><div className="language-switch" aria-label={lang === "kz" ? "Тіл" : "Язык"}><Link href={`${pathname}?${lang === "kz" ? search : alternate}`} hrefLang="kk" aria-current={lang === "kz" ? "true" : undefined}>Қаз</Link><Link href={`${pathname}?${lang === "ru" ? search : alternate}`} hrefLang="ru" aria-current={lang === "ru" ? "true" : undefined}>Рус</Link></div>{adminHost && staff ? <form method="post" action="/api/auth/logout"><input name="csrf" type="hidden" value={staff.csrf} /><Link className="staff-name" href={href("/admin", lang)}>{staff.name}</Link><button className="text-button" type="submit">{t.logout}</button></form> : null}</div></>;
}
