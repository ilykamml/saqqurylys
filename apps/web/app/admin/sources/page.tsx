import { getRegions, getSources } from "@saq/db";
import { getActiveDataset } from "@saq/config";
import { AdminForm, Badge, Field, Metadata, Panel } from "@saq/ui";
import { AdminNotice, ReasonField } from "../../../components/admin-fields";
import { requireStaff } from "../../../lib/auth";
import { date, dictionary, label, language, type SearchValues } from "../../../lib/i18n";
import { externalUrl } from "../../../lib/present";

export default async function SourcesPage({ searchParams }: { searchParams: Promise<SearchValues> }) {
  const staff = await requireStaff("admin");
  const query = await searchParams;
  const lang = language(query.lang);
  const t = dictionary(lang);
  const [sources, regions] = await Promise.all([getSources(), getRegions()]);
  const demo = getActiveDataset() === "demo";
  return <main id="main" lang={lang === "kz" ? "kk" : "ru"}>
    <h1>{t.sources}</h1>
    <AdminNotice query={query} lang={lang} />
    {demo && <p className="notice">{lang === "kz" ? "Көрсетілімде автоматты мониторинг пен кестелік жаңарту өшірулі. Жинау тек зерттеу сұрауынан басталады." : "В демо автоматический мониторинг и обновление по расписанию отключены. Сбор начинается только по запросу исследования."}</p>}
    {sources.map(source => <Panel key={source.id} title={source.name}>
      <div className="badge-row"><Badge>{source.adapterId}</Badge><Badge>{label(source.access, lang)}</Badge></div>
      {externalUrl(source.baseUrl) && <p><a href={externalUrl(source.baseUrl)!} rel="noreferrer">{source.baseUrl}</a></p>}
      <Metadata rows={[
        { label: t.transport, value: source.transport },
        { label: t.access, value: `${label(source.access, lang)} — ${source.accessReason ?? t.noEntries}` },
        { label: t.rights, value: source.rights },
        { label: lang === "kz" ? "Авторландыру" : "Авторизация", value: label(source.authorization, lang) },
        { label: t.lastAttempt, value: date(source.lastAttemptAt, lang) },
        { label: t.lastSuccess, value: date(source.lastSuccessAt, lang) },
        { label: t.error, value: source.lastError ?? t.noError },
        { label: t.materials, value: `${source.recordsCount}, ${t.versions.toLowerCase()}: ${source.versionsCount}` },
      ]} />
      <h3>{t.dataCoverage}</h3>
      <ul>{source.coverage.map(coverage => <li key={coverage.regionId}>{regions.find(region => region.id === coverage.regionId)?.[lang === "kz" ? "nameKk" : "name"] ?? coverage.regionId}: {label(coverage.supported ? "available" : "unsupported", lang)}. {coverage.note}</li>)}</ul>
      <AdminForm action="source" csrf={staff.csrf} returnTo="/admin/sources" lang={lang} submitLabel={t.save}>
        <input type="hidden" name="id" value={source.id} />
        <div className="inline-controls">
          <label className="check"><input name="enabled" type="checkbox" defaultChecked={source.enabled} />{t.enabled}</label>
          <label className="check"><input name="discoveryEnabled" type="checkbox" defaultChecked={source.discoveryEnabled} disabled={demo} />{t.monitoring}</label>
          {demo && source.discoveryEnabled && <input type="hidden" name="discoveryEnabled" value="on" />}
        </div>
        <div className="form-grid">
          <Field label={lang === "kz" ? "Тексеру аралығы, сағат" : "Интервал обхода, часы"}><input type="number" name="intervalHours" min={1} max={8760} defaultValue={source.schedule.intervalHours} readOnly={demo} required /></Field>
          <Field label={lang === "kz" ? "Талдауды бастау сағаты" : "Час начала анализа"}><input type="number" name="analysisHour" min={0} max={23} defaultValue={source.schedule.analysisHour} readOnly={demo} required /></Field>
          <Field label={lang === "kz" ? "Уақыт белдеуі IANA" : "Часовой пояс IANA"}><input name="timezone" defaultValue={source.schedule.timezone} readOnly={demo} required /></Field>
          <Field label={lang === "kz" ? "Бір мезгілдегі тапсырмалар" : "Одновременные задания"}><input type="number" name="concurrency" min={1} max={8} defaultValue={source.schedule.concurrency} required /></Field>
          <Field label={lang === "kz" ? "Сұраулар аралығы, мс" : "Пауза между запросами, мс"}><input type="number" name="minDelayMs" min={250} max={3600000} defaultValue={source.schedule.minDelayMs} required /></Field>
          <Field label={lang === "kz" ? "Бір айналымдағы сұрау шегі" : "Лимит запросов за обход"}><input type="number" name="maxRequestsPerRun" min={1} max={10000} defaultValue={source.schedule.maxRequestsPerRun} required /></Field>
        </div>
        <details><summary>{lang === "kz" ? "Қамту және сыртқы өңір кодтары" : "Покрытие и внешние коды регионов"}</summary>
          <Field label="JSON: regionId, supported, externalIds, note"><textarea name="coverage" maxLength={64000} defaultValue={JSON.stringify(source.coverage, null, 2)} /></Field>
        </details>
        <details><summary>{lang === "kz" ? "Құпиясыз адаптер параметрлері" : "Несекретные настройки адаптера"}</summary>
          <Field label="JSON"><textarea name="config" maxLength={32000} defaultValue={JSON.stringify(source.config, null, 2)} /></Field>
          <p className="muted">{lang === "kz" ? "Құпиясөздер, кілттер және браузер сессиялары бұл нысанда сақталмайды. Оларды серверде бөлек баптаңыз." : "Пароли, ключи и браузерные сессии здесь не хранятся. Они настраиваются отдельно на сервере."}</p>
        </details>
        <ReasonField lang={lang} />
      </AdminForm>
    </Panel>)}
  </main>;
}
