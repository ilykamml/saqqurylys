import { notFound } from "next/navigation";
import { getLegalChunk } from "@saq/db";
import { Badge, Metadata, Panel } from "@saq/ui";
import { date, dictionary, href, language, type SearchValues } from "../../../lib/i18n";
import { externalUrl } from "../../../lib/present";

export default async function LawPage({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<SearchValues> }) {
  const [{ id }, query] = await Promise.all([params, searchParams]); const lang = language(query.lang); const t = dictionary(lang);
  const chunk = await getLegalChunk(id); if (!chunk) notFound();
  const official = externalUrl(chunk.officialUrl);
  let original = official;
  if (official && (chunk.anchor || (chunk.page && /\.pdf(?:\?|$)/i.test(official)))) {
    const url = new URL(official); url.hash = chunk.anchor || `page=${chunk.page}`; original = url.href;
  }
  return <main id="main" lang={lang === "kz" ? "kk" : "ru"}><p><a href={href("/", lang)}>{t.catalogue}</a></p><h1>{chunk.title}</h1><Panel title={t.applicableLaw}><Badge>{chunk.versionEstablished ? t.version : t.uncertainty}</Badge><Metadata rows={[{ label: t.version, value: chunk.lawVersionId }, { label: lang === "kz" ? "Бап" : "Статья", value: chunk.article ?? t.notEstablished }, { label: lang === "kz" ? "Тармақ" : "Пункт", value: chunk.paragraph ?? t.notEstablished }, { label: t.page, value: chunk.page ?? t.notEstablished }, { label: t.period, value: `${date(chunk.validFrom, lang)} — ${date(chunk.validTo, lang)}` }, { label: t.fetchedDate, value: date(chunk.retrievedAt, lang) }]} />{!chunk.versionEstablished && <p className="notice">{lang === "kz" ? "Норманың қолданылған редакциясы анықталмаған. Осы үзіндіге ғана сүйеніп сөзсіз құқықтық қорытынды жасауға болмайды." : "Применимая редакция не установлена. Этот фрагмент сам по себе не дает основания для безусловного правового вывода."}</p>}{!chunk.textComplete && <p className="notice">{lang === "kz" ? "Сақталған мәтін толық емес. Түпнұсқаны тексеру қажет." : "Сохраненный текст неполон. Необходимо проверить оригинал."}</p>}{original && <p><a href={original} rel="noreferrer">{t.original}</a></p>}<pre className="text-content">{chunk.text}</pre></Panel></main>;
}
