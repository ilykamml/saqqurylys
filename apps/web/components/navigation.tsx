"use client";

import Link from "next/link";
import { useEffect, useId, useRef, useState } from "react";
import { usePathname, useSearchParams } from "next/navigation";
import { dictionary, href, language } from "../lib/i18n";
import { trackMaterialEntry } from "./material-return-link";
import { catalogueOrigin } from "../lib/catalogue-location";
import type { AccessIdentity } from "./private-access/access-client";

export function Navigation({ staff, adminHost }: { staff: Pick<AccessIdentity, "name" | "csrf" | "role"> | null; adminHost: boolean }) {
  const pathname = usePathname();
  const search = useSearchParams();
  const [menuOpen, setMenuOpen] = useState(false);
  const menuId = useId();
  const menuButton = useRef<HTMLButtonElement>(null);
  useEffect(() => { setMenuOpen(false); }, [pathname, search]);
  const lang = language(search.get("lang") ?? undefined);
  const t = dictionary(lang);
  useEffect(() => { document.documentElement.lang = lang === "kz" ? "kk" : "ru"; }, [lang]);
  useEffect(() => {
    document.addEventListener("click", trackMaterialEntry, true);
    return () => document.removeEventListener("click", trackMaterialEntry, true);
  }, []);
  const admin = adminHost && staff?.role === "admin";
  const links = [
    { path: "/", title: lang === "kz" ? "Тұрғын үй кешендері" : "Жилые комплексы" },
    { path: "/methodology", title: lang === "kz" ? "Әдістеме" : "Методика" },
    ...(staff ? [{ path: "/work/materials", title: t.materials }, { path: "/work/signals", title: t.signals }, { path: "/research", title: lang === "kz" ? "Зерттеу" : "Исследование" }] : []),
  ];
  const adminLinks = [
    { path: "/admin/jobs", title: lang === "kz" ? "Агент жұмысы" : "Работа агента" },
    { path: "/admin/objects", title: lang === "kz" ? "Тапсырмалар" : "Поручения" },
    { path: "/demo", title: lang === "kz" ? "Дереккөздерден іздеу" : "Поиск по источникам" },
    { path: "/admin/access", title: lang === "kz" ? "Пайдаланушылар мен шақырулар" : "Пользователи и приглашения" },
  ];
  const alternate = new URLSearchParams(search.toString());
  alternate.set("lang", lang === "ru" ? "kz" : "ru");
  const catalogue = new URL(pathname === "/" ? `/?${search}` : catalogueOrigin(search.get("from") ?? "") ?? "/", "https://catalogue.invalid");
  catalogue.searchParams.set("lang", lang);
  const catalogueHref = `${catalogue.pathname}${catalogue.search}${catalogue.hash}`;
  return <>
    <Link className="brand" href={catalogueHref} aria-label={lang === "kz" ? "Saq Qurylys — басты бет" : "Saq Qurylys — главная"}><img src="/identity/saq-qurylys-mark.svg" alt="" width={42} height={42} /><span>saq qurylys</span></Link>
    <button ref={menuButton} className="mobile-menu-toggle" type="button" aria-expanded={menuOpen} aria-controls={menuId} onClick={() => setMenuOpen(open => !open)} onKeyDown={event => { if (event.key === "Escape") setMenuOpen(false); }}>{menuOpen ? (lang === "kz" ? "Жабу" : "Закрыть") : (lang === "kz" ? "Мәзір" : "Меню")} <span aria-hidden="true">{menuOpen ? "×" : "☰"}</span></button>
    <div id={menuId} className="header-menu" data-open={menuOpen} onKeyDown={event => {
      if (event.key === "Escape") {
        setMenuOpen(false);
        menuButton.current?.focus();
      }
    }}>
    <nav className="primary-nav" aria-label={lang === "kz" ? "Негізгі мәзір" : "Основная навигация"}>
      {links.map(link => <Link key={link.path} href={link.path === "/" ? catalogueHref : href(link.path, lang)} aria-current={(link.path === "/" ? pathname === "/" || pathname.startsWith("/projects") || pathname.startsWith("/companies") : pathname.startsWith(link.path)) ? "page" : undefined}>{link.title}</Link>)}
    </nav>
    <div className="header-tools">
      <div className="language-switch" aria-label={lang === "kz" ? "Тіл" : "Язык"}><Link href={`${pathname}?${lang === "kz" ? search : alternate}`} hrefLang="kk" aria-current={lang === "kz" ? "true" : undefined}>Қаз</Link><Link href={`${pathname}?${lang === "ru" ? search : alternate}`} hrefLang="ru" aria-current={lang === "ru" ? "true" : undefined}>Рус</Link></div>
      {staff && <form method="post" action="/api/auth/logout"><input name="csrf" type="hidden" value={staff.csrf} /><Link className="staff-name" href={href("/account/passkeys", lang)}>{staff.name}</Link><button className="text-button" type="submit">{t.logout}</button></form>}
    </div>
    <nav className="account-nav" aria-label={lang === "kz" ? "Тіркелгі" : "Учётная запись"}>
      <Link href={href("/account/passkeys", lang)} aria-current={pathname === "/account/passkeys" ? "page" : undefined}>{lang === "kz" ? "Менің кіру кілттерім" : "Мои ключи доступа"}</Link>
      {admin && <details className="admin-menu" open={pathname.startsWith("/admin") || pathname === "/demo"}><summary>{lang === "kz" ? "Әкімшілік" : "Администрирование"}</summary><nav aria-label={lang === "kz" ? "Әкімшілік бөлімдер" : "Административные разделы"}>{adminLinks.map(link => <Link key={link.path} href={href(link.path, lang)} aria-current={pathname.startsWith(link.path) ? "page" : undefined}>{link.title}</Link>)}</nav></details>}
    </nav>
    </div>
  </>;
}
