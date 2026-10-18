import { getRegions, getSources } from "@saq/db";
import { getActiveDataset } from "@saq/config";
import { AdminForm, Badge, Field, Metadata, Panel } from "@saq/ui";
import { AdminNotice, ReasonField } from "../../../components/admin-fields";
import { requireStaff } from "../../../lib/auth";
import { dictionary, label, language, type SearchValues } from "../../../lib/i18n";

export default async function RegionsPage({ searchParams }: { searchParams: Promise<SearchValues> }) {
  const staff = await requireStaff("admin");
  const query = await searchParams;
  const lang = language(query.lang);
  const t = dictionary(lang);
  const [regions, sources] = await Promise.all([getRegions(), getSources()]);
  const demo = getActiveDataset() === "demo";
  return <main id="main" lang={lang === "kz" ? "kk" : "ru"}>
    <h1>{t.regions}</h1>
    <AdminNotice query={query} lang={lang} />
    {demo ? <p className="notice">{lang === "kz" ? "Көрсетілімде автоматты мониторинг пен кестелік жаңарту өшірулі. Жинау тек зерттеу сұрауынан басталады." : "В демо автоматический мониторинг и обновление по расписанию отключены. Сбор начинается только по запросу исследования."}</p> : <Panel title={t.enableAll}>
      <p>{t.enableAllHint}</p>
      <AdminForm action="regions-enable-all" csrf={staff.csrf} returnTo="/admin/regions" lang={lang} submitLabel={t.enableAll}><ReasonField lang={lang} /></AdminForm>
    </Panel>}
    <Panel title={lang === "kz" ? "Қала немесе өңір қосу" : "Добавить город или регион"}>
      <p className="muted">{lang === "kz" ? "Жаңа жазба ата-аналық өңірдің баптауларын алады. Дереккөздердің нақты қамтуы бөлек тексеріледі." : "Новая запись наследует настройки родительского региона. Фактическое покрытие источников проверяется отдельно."}</p>
      <AdminForm action="region-create" csrf={staff.csrf} returnTo="/admin/regions" lang={lang} submitLabel={lang === "kz" ? "Қосу" : "Добавить"}>
        <div className="form-grid">
          <Field label="ID"><input name="id" maxLength={200} /></Field>
          <Field label={lang === "kz" ? "Орысша атауы" : "Название на русском"}><input name="name" required maxLength={200} /></Field>
          <Field label={lang === "kz" ? "Қазақша атауы" : "Название на казахском"}><input name="nameKk" required maxLength={200} /></Field>
          <Field label={t.scope}><select name="kind" defaultValue="city"><option value="city">{lang === "kz" ? "Қала" : "Город"}</option><option value="region">{t.region}</option></select></Field>
          <Field label={lang === "kz" ? "Ата-аналық өңір" : "Родительский регион"}><select name="parentId" required>{regions.filter(region => region.kind !== "city").map(region => <option key={region.id} value={region.id}>{lang === "kz" ? region.nameKk : region.name}</option>)}</select></Field>
        </div>
        <Field label={lang === "kz" ? "Дереккөздердегі сыртқы кодтар, JSON" : "Внешние коды в источниках, JSON"}><textarea name="externalIds" maxLength={16000} defaultValue="{}" /></Field>
        <ReasonField lang={lang} />
      </AdminForm>
    </Panel>
    {regions.map(region => <Panel key={region.id} title={lang === "kz" ? region.nameKk : region.name}>
      <Metadata rows={[{ label: "ID", value: region.id }, { label: t.progress, value: <Badge>{label(region.fillStatus, lang)}</Badge> }, { label: t.period, value: region.timezone }]} />
      <AdminForm action="region" csrf={staff.csrf} returnTo="/admin/regions" lang={lang} submitLabel={t.save}>
        <input type="hidden" name="id" value={region.id} />
        <div className="inline-controls">
          <label className="check"><input type="checkbox" name="discoveryEnabled" defaultChecked={region.discoveryEnabled} disabled={demo} />{t.monitoring}</label>
          {demo && region.discoveryEnabled && <input type="hidden" name="discoveryEnabled" value="on" />}
          <label className="check"><input type="checkbox" name="publicEnabled" defaultChecked={region.publicEnabled} />{lang === "kz" ? "Каталогта көрсету" : "Показывать в каталоге"}</label>
          <label className="check"><input type="checkbox" name="schedulesEnabled" defaultChecked={region.schedulesEnabled} disabled={demo} />{t.schedule}</label>
          {demo && region.schedulesEnabled && <input type="hidden" name="schedulesEnabled" value="on" />}
        </div>
        <details><summary>{lang === "kz" ? "Дереккөздердегі сыртқы өңір кодтары" : "Внешние коды региона в источниках"}</summary>
          <Field label="JSON"><textarea name="externalIds" maxLength={16000} defaultValue={JSON.stringify(region.externalIds, null, 2)} /></Field>
        </details>
        <ReasonField lang={lang} />
      </AdminForm>
      <h3>{t.dataCoverage}</h3>
      {sources.map(source => {
        const coverage = source.coverage.find(item => item.regionId === region.id);
        return <p key={source.id}><strong>{source.name}:</strong> {coverage ? `${label(coverage.supported ? source.access : "unsupported", lang)} — ${coverage.note}` : label("unsupported", lang)}</p>;
      })}
    </Panel>)}
  </main>;
}
