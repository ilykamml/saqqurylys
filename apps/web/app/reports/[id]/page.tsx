import { notFound } from "next/navigation";
import { getMaterialsForReport, getReport } from "@saq/db";
import { StoredReport } from "../../../components/stored-report";
import { dictionary, href, language, type SearchValues } from "../../../lib/i18n";

export default async function ReportPage({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<SearchValues> }) {
  const [{ id }, query] = await Promise.all([params, searchParams]);
  const lang = language(query.lang); const t = dictionary(lang);
  const report = await getReport(id); if (!report) notFound();
  const materials = await getMaterialsForReport(report.id);
  const subjectPath = report.subject.type === "company" ? "companies" : report.subject.type === "material" ? "materials" : "projects";
  return <main id="main" lang={lang === "kz" ? "kk" : "ru"}><p><a href={href(`/${subjectPath}/${encodeURIComponent(report.subject.id)}`, lang)}>{t.related}: {report.subject.id}</a></p><h1>{t.report} — {t.version} {report.version}</h1><StoredReport state={{ status: "ready", report, history: [], lastError: null }} materials={materials} lang={lang} /></main>;
}
