import { notFound } from "next/navigation";
import { getCompany, getMaterial, getMaterialsForReport, getProject, getReport } from "@saq/db";
import { Metadata } from "@saq/ui";
import { ReportDocument } from "../../../components/stored-report";
import { BackLink } from "../../../components/document-ui";
import { PrintButton } from "../../../components/print-button";
import { date, dictionary, href, language, type SearchValues } from "../../../lib/i18n";

export default async function ReportPage({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<SearchValues> }) {
  const [{ id }, query] = await Promise.all([params, searchParams]);
  const lang = language(query.lang); const t = dictionary(lang);
  const report = await getReport(id); if (!report) notFound();
  const [materials, subject] = await Promise.all([getMaterialsForReport(report.id), report.subject.type === "company" ? getCompany(report.subject.id) : report.subject.type === "material" ? getMaterial(report.subject.id) : getProject(report.subject.id)]);
  const subjectPath = report.subject.type === "company" ? "companies" : report.subject.type === "material" ? "materials" : "projects";
  const subjectName = subject && "name" in subject ? subject.name : subject && "title" in subject ? subject.title : report.subject.id;
  return <main id="main" className="report-page" lang={lang === "kz" ? "kk" : "ru"}>
    <BackLink to={href(`/${subjectPath}/${encodeURIComponent(report.subject.id)}`, lang)}>{subjectName}</BackLink>
    <div className="page-heading"><div><p className="eyebrow brand-color">{lang === "kz" ? "Толық есеп" : "Подробный отчёт"}</p><h1>{subjectName}</h1><div className="page-meta"><span>{date(report.publishedAt, lang)}, {t.version.toLocaleLowerCase("ru")} {report.version}</span><span>{report.body.scope.partIds.join(", ") || (lang === "kz" ? "Барлық блоктар" : "Все блоки")}</span></div></div><PrintButton label={lang === "kz" ? "Басып шығару және PDF" : "Печать и PDF"} /></div>
    {((lang === "kz" && report.body.language !== "kk") || (lang === "ru" && report.body.language === "kk")) && <p className="muted">{report.body.language === "kk" ? "Отчёт опубликован на казахском языке" : "Есеп орыс тілінде жарияланған"}</p>}
    <ReportDocument report={report} materials={materials} lang={lang} />
    <details className="panel"><summary>{lang === "kz" ? "Есеп деректемелері" : "Реквизиты отчёта"}</summary><Metadata rows={[{ label: t.prepared, value: date(report.generatedAt, lang) }, { label: t.published, value: date(report.publishedAt, lang) }, { label: t.cutoff, value: date(report.observationCutoffAt, lang) }, { label: t.reportLanguage, value: report.body.language === "kk" ? "Қазақша" : "Русский" }, { label: t.version, value: report.id }]} /></details>
  </main>;
}
