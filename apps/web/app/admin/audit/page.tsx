import Link from "next/link";
import { getAdminProjects, getAuditEntries, getSources } from "@saq/db";
import { AgentActivity } from "../../../components/agent-activity";
import { requireStaff } from "../../../lib/auth";
import { activityViews } from "../../../lib/agent-activity";
import { href, language, type SearchValues } from "../../../lib/i18n";

export default async function AuditPage({ searchParams }: { searchParams: Promise<SearchValues> }) {
  const staff = await requireStaff(); const query = await searchParams; const lang = language(query.lang);
  const [entries, catalogue, sources] = await Promise.all([getAuditEntries(), getAdminProjects(staff, { includeHistory: true, pageSize: 100 }), getSources()]);
  return <main id="main" lang={lang === "kz" ? "kk" : "ru"}><div className="page-heading"><h1>{lang === "kz" ? "Өзгерістер журналы" : "Журнал изменений"}</h1><Link href={href("/admin/jobs", lang)}>{lang === "kz" ? "Агент жұмысы" : "Работа агента"} →</Link></div><AgentActivity items={activityViews([], entries, catalogue.items, sources, lang)} lang={lang} /></main>;
}
