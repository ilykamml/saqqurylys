import { notFound } from "next/navigation";
import { getSignal } from "@saq/db";
import { AdminForm, Panel } from "@saq/ui";
import { SignalDetails } from "../../../../components/signal-details";
import { AdminNotice, ReasonField } from "../../../../components/admin-fields";
import { requireStaff } from "../../../../lib/auth";
import { loadMaterials } from "../../../../lib/present";
import { date, dictionary, href, language, one, type SearchValues } from "../../../../lib/i18n";

export default async function SignalPage({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<SearchValues> }) {
  const staff = await requireStaff();
  const [{ id }, query] = await Promise.all([params, searchParams]);
  const lang = language(query.lang);
  const t = dictionary(lang);
  const signal = await getSignal(id);
  if (!signal) notFound();
  const version = signal.versions.find(item => item.id === (one(query.version) || signal.currentVersionId));
  if (!version) notFound();
  const materials = await loadMaterials(version.evidence.map(item => item.materialId), version.reportVersionId ?? undefined);
  return <main id="main" lang={lang === "kz" ? "kk" : "ru"}>
    <p><a href={href("/work/signals", lang)}>{t.signals}</a></p>
    <AdminNotice query={query} lang={lang} />
    <SignalDetails signal={signal} version={version} materials={materials} lang={lang} />
    <Panel title={t.versions}><ul>{signal.versions.map(item => <li key={item.id}><a href={href(`/work/signals/${encodeURIComponent(signal.id)}`, lang, { version: item.id })}>{t.version} {item.version}</a> — {date(item.createdAt, lang)}</li>)}</ul></Panel>
    {version.id === signal.currentVersionId && <Panel title={t.action}>
      <AdminForm endpoint="/api/work" action="signal-review" csrf={staff.csrf} returnTo={href(`/work/signals/${encodeURIComponent(signal.id)}`, lang, { version: version.id })} lang={lang}>
        <input type="hidden" name="signalId" value={signal.id} />
        <input type="hidden" name="versionId" value={version.id} />
        <ReasonField lang={lang} label={t.reviewReason} />
        <div className="actions">
          <button name="decision" value="confirm">{t.confirm}</button>
          <button name="decision" value="return" className="secondary">{t.return}</button>
        </div>
      </AdminForm>
    </Panel>}
    <p className="no-print"><a className="button" href={href(`/work/signals/${encodeURIComponent(signal.id)}/print`, lang, { version: version.id })}>{t.print}</a></p>
  </main>;
}
