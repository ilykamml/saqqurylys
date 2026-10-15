import { getAuditEntries } from "@saq/db";
import { Badge } from "@saq/ui";
import { requireStaff } from "../../../lib/auth";
import { date, dictionary, label, language, type SearchValues } from "../../../lib/i18n";

export default async function AuditPage({ searchParams }: { searchParams: Promise<SearchValues> }) {
  await requireStaff(); const query = await searchParams; const lang = language(query.lang); const t = dictionary(lang);
  const entries = await getAuditEntries();
  return <main id="main" lang={lang === "kz" ? "kk" : "ru"}><h1>{t.audit}</h1>{entries.length ? <div className="table-scroll"><table><thead><tr><th>{t.time}</th><th>{t.actor}</th><th>{t.action}</th><th>{t.scope}</th><th>{t.reason}</th></tr></thead><tbody>{entries.map(entry => <tr key={entry.id}><td>{date(entry.createdAt, lang)}</td><td>{entry.actorId} <Badge>{label(entry.actorRole, lang)}</Badge></td><td>{label(entry.action, lang)}</td><td>{label(entry.subjectType, lang)}: {entry.subjectId}</td><td>{entry.reason}</td></tr>)}</tbody></table></div> : <p>{t.noEntries}</p>}</main>;
}
