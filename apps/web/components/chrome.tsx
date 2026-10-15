"use client";

import { useSearchParams } from "next/navigation";
import { dictionary, language } from "../lib/i18n";

export function DemoNotice({ demo }: { demo: boolean }) {
  const lang = language(useSearchParams().get("lang") ?? undefined);
  return demo ? <aside className="demo-notice" role="note">{dictionary(lang).demo}</aside> : null;
}
export function Footer() {
  const lang = language(useSearchParams().get("lang") ?? undefined);
  return <footer className="site-footer shell">{lang === "kz" ? <><p>SAQ QURYLYS — құжаттар, тарих және қорытынды негіздері.</p><p>Балл алаяқтық ықтималдығын емес, тексеру басымдығын көрсетеді. Белгісіз мәлімет қауіпсіздікті немесе бұзушылықтың жоқтығын білдірмейді.</p></> : <><p>SAQ QURYLYS — документы, история и основания выводов.</p><p>Балл означает приоритет проверки, не вероятность мошенничества. Неизвестные сведения не означают отсутствие нарушения или безопасность.</p></>}</footer>;
}
