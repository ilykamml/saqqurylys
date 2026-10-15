import type { Material, ReportState, ReportVersion } from "@saq/domain";
import { Badge, EmptyState, Metadata, Panel, ReportSections } from "@saq/ui";
import { date, dictionary, href, label, type Language } from "../lib/i18n";
import { reportView } from "../lib/present";

export function StoredReport({ state, materials, lang, selected }: { state: ReportState; materials: Material[]; lang: Language; selected?: ReportVersion | null }) {
  const t = dictionary(lang);
  const report = selected === undefined ? state.report : selected;
  const status = selected === null ? "missing" : state.status;
  return <section id="report">
    <Panel title={t.report}>
      <div className="badge-row"><Badge>{label(status, lang)}</Badge>{report?.authoredFixture && <Badge tone="demo">{t.synthetic}</Badge>}</div>
      {report ? <>
        <Metadata rows={[
          { label: t.version, value: `${report.version} — ${report.id}` },
          { label: t.prepared, value: date(report.generatedAt, lang) },
          { label: t.published, value: date(report.publishedAt, lang) },
          { label: t.cutoff, value: date(report.observationCutoffAt, lang) },
          { label: t.reportLanguage, value: report.body.language === "kk" ? "Қазақша" : "Русский" },
          { label: lang === "kz" ? "Осы нұсқаның қолжетімді тілдері" : "Доступные языки этой версии", value: report.body.availableLanguages.map(value => value === "kk" ? "Қазақша" : "Русский").join(", ") },
          { label: t.scope, value: report.body.scope.partIds.length ? report.body.scope.partIds.join(", ") : t.all },
        ]} />
        {lang === "kz" && report.body.language !== "kk" && <p className="notice">{t.translationMissing}</p>}
        {lang === "ru" && report.body.language === "kk" && <p className="notice">Русский перевод этой версии не опубликован. Показан оригинал на казахском.</p>}
        <a href={href(`/reports/${encodeURIComponent(report.id)}`, lang)}>{t.openReport}</a>
      </> : <EmptyState title={t.noReport}>{t.noReportHint}</EmptyState>}
      {["failed", "needs_configuration", "updating", "queued"].includes(status) && report && <p className="notice">{lang === "kz" ? "Соңғы сәтті есеп көрсетілген. Жаңарту күйі жоғарыда берілген." : "Показан последний успешно опубликованный отчет. Состояние обновления указано выше."}</p>}
      {state.history.length > 1 && <details><summary>{t.versions}</summary><ul>{state.history.map(version => <li key={version.id}><a href={href(`/reports/${encodeURIComponent(version.id)}`, lang)}>{t.version} {version.version}</a> — {date(version.publishedAt, lang)}</li>)}</ul></details>}
    </Panel>
    {report && <div lang={report.body.language === "kk" ? "kk" : "ru"}><ReportSections report={reportView(report, materials, lang)} labels={t} /></div>}
  </section>;
}
