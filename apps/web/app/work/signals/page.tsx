import { getSignals } from "@saq/db";
import { Badge, Metadata, Panel } from "@saq/ui";
import { requireStaff } from "../../../lib/auth";
import { dictionary, href, label, language, type SearchValues } from "../../../lib/i18n";

export default async function SignalsPage({ searchParams }: { searchParams: Promise<SearchValues> }) {
  await requireStaff(); const query = await searchParams; const lang = language(query.lang); const t = dictionary(lang);
  const signals = await getSignals();
  return <main id="main" lang={lang === "kz" ? "kk" : "ru"}><h1>{t.signals}</h1><p>{t.signalDisclaimer}</p>{signals.map(signal => {
    const version = signal.versions.find(item => item.id === signal.currentVersionId);
    return <Panel key={signal.id} title={signal.projectName}><Badge>{label(signal.status, lang)}</Badge><Metadata rows={[{ label: t.score, value: version ? (version.risk.score === 0 && version.risk.unknownCount >= 6 ? (lang === "kz" ? "Мәлімет жеткіліксіз" : "Недостаточно данных") : `${version.risk.score} — ${label(version.risk.zone, lang)}`) : t.notEstablished }, { label: t.unknowns, value: version?.risk.unknownCount ?? t.notEstablished }, { label: t.scope, value: (version?.risk.scope.partIds ?? signal.partIds).join(", ") || t.project }]} /><a href={href(`/work/signals/${encodeURIComponent(signal.id)}`, lang, { version: version?.id })}>{t.signalTitle}</a></Panel>;
  })}{signals.length === 0 && <p>{t.noEntries}</p>}</main>;
}
