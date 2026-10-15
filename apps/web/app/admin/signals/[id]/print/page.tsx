import { notFound } from "next/navigation";
import { getSignal } from "@saq/db";
import { SignalDetails } from "../../../../../components/signal-details";
import { PrintButton } from "../../../../../components/print-button";
import { requireStaff } from "../../../../../lib/auth";
import { loadMaterials } from "../../../../../lib/present";
import { dictionary, href, language, one, type SearchValues } from "../../../../../lib/i18n";

export default async function PrintSignal({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<SearchValues> }) {
  await requireStaff(); const [{ id }, query] = await Promise.all([params, searchParams]); const lang = language(query.lang); const t = dictionary(lang);
  const signal = await getSignal(id); if (!signal) notFound();
  const version = signal.versions.find(item => item.id === (one(query.version) || signal.currentVersionId)); if (!version) notFound();
  const materials = await loadMaterials(version.evidence.map(item => item.materialId), version.reportVersionId ?? undefined);
  return <main id="main" lang={lang === "kz" ? "kk" : "ru"}><div className="no-print"><p><a href={href(`/admin/signals/${encodeURIComponent(signal.id)}`, lang, { version: version.id })}>{t.signalTitle}</a></p><PrintButton label={t.print} /><p>{t.printHint}</p></div><SignalDetails signal={signal} version={version} materials={materials} lang={lang} /></main>;
}
