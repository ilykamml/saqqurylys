"use client";

import Link from "next/link";
import { usePathname, useSearchParams } from "next/navigation";
import { dictionary, href, language } from "../lib/i18n";
import { ComparisonTray } from "./comparison-selection";

export function DemoNotice({ demo }: { demo: boolean }) {
  const lang = language(useSearchParams().get("lang") ?? undefined);
  return demo ? <aside className="demo-notice" role="note">{dictionary(lang).demo}</aside> : null;
}
export function Footer({ adminHost }: { adminHost: boolean }) {
  const search = useSearchParams();
  const lang = language(search.get("lang") ?? undefined);
  const path = usePathname();
  const isMap = path === "/" && search.get("view") === "map";
  return <><ComparisonTray lang={lang} />{!isMap && <footer className="site-footer shell"><div><img src="/identity/saq-qurylys-mark.svg" width={30} height={30} alt="" /><span>saq qurylys</span></div><p>{lang === "kz" ? "Құжаттар, тарих және қорытынды негіздері." : "Документы, история и основания выводов."}</p><Link href={href("/methodology", lang)}>{lang === "kz" ? "Әдістеме" : "Методика"}</Link>{adminHost && !path.startsWith("/admin") && <Link href={href("/admin", lang)}>{lang === "kz" ? "Агент жұмысы" : "Работа агента"}</Link>}</footer>}</>;
}
