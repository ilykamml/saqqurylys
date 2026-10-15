import { getAdminProjects, getIdentityQueue, getRegions, getSources } from "@saq/db";
import { AdminForm, Badge, Field, Metadata, Panel } from "@saq/ui";
import { AdminNotice, ReasonField } from "../../../components/admin-fields";
import { requireStaff } from "../../../lib/auth";
import { dictionary, href, label, language, one, type SearchValues } from "../../../lib/i18n";

export default async function ObjectsPage({ searchParams }: { searchParams: Promise<SearchValues> }) {
  const staff = await requireStaff("admin");
  const query = await searchParams;
  const lang = language(query.lang);
  const t = dictionary(lang);
  const [catalogue, regions, queue, sources] = await Promise.all([
    getAdminProjects(staff, { includeHistory: true, q: one(query.q), pageSize: 100 }),
    getRegions(), getIdentityQueue(), getSources(),
  ]);
  const projects = catalogue.items;
  return <main id="main" lang={lang === "kz" ? "kk" : "ru"}>
    <h1>{t.objects}</h1>
    <AdminNotice query={query} lang={lang} />
    <Panel title={t.identityQueue}>
      <p>{t.duplicateHint}</p>
      {queue.length ? queue.map(item => <article className="finding" key={item.id}>
        <Badge>{label(item.kind, lang)} — {label(item.status, lang)}</Badge>
        <p>{item.reason}</p>
        <Metadata rows={[
          { label: t.project, value: item.projectId ? <a href={href(`/projects/${encodeURIComponent(item.projectId)}`, lang)}>{item.projectId}</a> : t.notEstablished },
          { label: t.related, value: item.candidateProjectId ? <a href={href(`/projects/${encodeURIComponent(item.candidateProjectId)}`, lang)}>{item.candidateProjectId}</a> : t.notEstablished },
        ]} />
        {item.materialId && <p><a href={href("/admin/materials", lang, { material: item.materialId, subject: item.projectId ?? "" })}>{t.linkMaterial}: {item.materialId}</a></p>}
        {item.status === "pending" && <AdminForm action="identity-resolve" csrf={staff.csrf} returnTo="/admin/objects" lang={lang} submitLabel={item.kind === "duplicate" ? (lang === "kz" ? "Бөлек нысандар деп белгілеу" : "Считать разными объектами") : t.save}>
          <input type="hidden" name="id" value={item.id} />
          {item.kind === "duplicate" ? <><input type="hidden" name="decision" value="dismiss" /><p className="notice">{lang === "kz" ? "Бір нысан болса, төмендегі біріктіру нысанын пайдаланыңыз. Бұл батырма сәйкестікті қабылдамайды және нысандарды бөлек қалдырады." : "Если это один объект, используйте объединение ниже. Эта кнопка отклоняет совпадение и оставляет объекты разными."}</p></> : <Field label={t.action}><select name="decision"><option value="confirm">{lang === "kz" ? "Сәйкестігін растау" : "Подтвердить идентичность"}</option><option value="dismiss">{lang === "kz" ? "Болжамды сәйкестікті қабылдамау" : "Отклонить предполагаемое совпадение"}</option></select></Field>}
          <ReasonField lang={lang} />
        </AdminForm>}
      </article>) : <p>{t.noEntries}</p>}
    </Panel>
    <Panel title={t.createObject}>
      <AdminForm action="project-create" csrf={staff.csrf} returnTo="/admin/objects" lang={lang} submitLabel={t.createObject}>
        <div className="form-grid">
          <Field label={t.name}><input name="name" required maxLength={200} /></Field>
          <Field label={t.address}><input name="address" required maxLength={500} /></Field>
          <Field label={t.region}><select name="regionId" required><option value="">{t.notEstablished}</option>{regions.filter(region => region.kind !== "country").map(region => <option key={region.id} value={region.id}>{lang === "kz" ? region.nameKk : region.name}</option>)}</select></Field>
          <Field label={lang === "kz" ? "Қала" : "Город"}><select name="cityId" required><option value="">{t.notEstablished}</option>{regions.filter(region => region.kind === "city").map(region => <option key={region.id} value={region.id}>{lang === "kz" ? region.nameKk : region.name}</option>)}</select></Field>
          <Field label={t.stage}><select name="stage" defaultValue="unknown">{["announced", "design", "construction", "paused", "commissioned", "cancelled", "unknown"].map(stage => <option key={stage} value={stage}>{label(stage, lang)}</option>)}</select></Field>
          <Field label={`${t.company} ID`}><input name="companyId" list="companies" /></Field>
        </div>
        <datalist id="companies">{projects.filter((project, index, all) => project.companyId && all.findIndex(other => other.companyId === project.companyId) === index).map(project => <option key={project.companyId} value={project.companyId!}>{project.companyName}</option>)}</datalist>
        <Field label={t.details}><textarea name="description" maxLength={5000} /></Field>
        <Field label={t.website}><textarea name="sourceUrls" maxLength={8000} /></Field>
        <ReasonField lang={lang} />
      </AdminForm>
    </Panel>
    <Panel title={lang === "kz" ? "Нысанға блок қосу" : "Добавить блок объекта"}>
      <p className="muted">{lang === "kz" ? "Негіздер мен мерзімдер өздігінен қосылмайды. Жасалған блоктың ID мәнін тиісті материалға байланыстырыңыз." : "Основания и сроки не добавляются автоматически. ID созданного блока укажите при привязке соответствующего материала."}</p>
      <AdminForm action="project-part-add" csrf={staff.csrf} returnTo="/admin/objects" lang={lang} submitLabel={lang === "kz" ? "Блок қосу" : "Добавить блок"}>
        <div className="form-grid">
          <Field label={t.project}><input name="projectId" required list="project-ids" /></Field>
          <Field label={t.block}><input name="name" required maxLength={200} /></Field>
          <Field label={t.stage}><select name="stage" defaultValue="unknown">{["announced", "design", "construction", "paused", "commissioned", "cancelled", "unknown"].map(stage => <option key={stage} value={stage}>{label(stage, lang)}</option>)}</select></Field>
        </div>
        <ReasonField lang={lang} />
      </AdminForm>
    </Panel>
    <Panel title={t.search}>
      <form method="get" className="inline-controls">
        <input type="hidden" name="lang" value={lang} />
        <Field label={t.search}><input name="q" defaultValue={one(query.q)} maxLength={200} /></Field>
        <button>{t.search}</button>
      </form>
      <p>{t.total}: {catalogue.total}</p>
      <ul>{projects.map(project => <li key={project.id}><a href={href(`/projects/${encodeURIComponent(project.id)}`, lang)}>{project.name}</a> — {project.id}, {label(project.stage, lang)}</li>)}</ul>
    </Panel>
    <div className="summary-grid">
      <Panel title={t.merge}>
        <AdminForm action="project-merge" csrf={staff.csrf} returnTo="/admin/objects" lang={lang} submitLabel={t.merge}>
          <Field label={t.mergeFrom}><input name="fromId" list="project-ids" required /></Field>
          <Field label={t.mergeTo}><input name="toId" list="project-ids" required /></Field>
          <ReasonField lang={lang} />
        </AdminForm>
      </Panel>
      <Panel title={t.split}>
        <AdminForm action="project-split" csrf={staff.csrf} returnTo="/admin/objects" lang={lang} submitLabel={t.split}>
          <Field label={t.project}><input name="projectId" list="project-ids" required /></Field>
          <Field label={t.newName}><input name="name" required maxLength={200} /></Field>
          <Field label={t.partIds}><input name="partIds" /></Field>
          <Field label={t.materialIds}><input name="materialIds" /></Field>
          <ReasonField lang={lang} />
        </AdminForm>
      </Panel>
    </div>
    <datalist id="project-ids">{projects.map(project => <option key={project.id} value={project.id}>{project.name}</option>)}</datalist>
    <Panel title={lang === "kz" ? "Нысан геометриясын қосу" : "Добавить геометрию объекта"}>
      <p className="notice">{t.geometryWarning}</p>
      <AdminForm action="geometry-import" csrf={staff.csrf} returnTo="/admin/objects" lang={lang} submitLabel={t.save}>
        <div className="form-grid">
          <Field label={t.project}><input name="projectId" required list="project-ids" /></Field>
          <Field label={t.block}><input name="partId" /></Field>
          <Field label={t.mapLegend}><select name="kind" defaultValue="inferred_construction_zone">{["project_point", "land_parcel", "building_footprint", "cadastral_quarter", "planning_element", "inferred_construction_zone"].map(kind => <option key={kind} value={kind}>{label(kind, lang)}</option>)}</select></Field>
          <Field label={lang === "kz" ? "Координаттар жүйесі" : "Система координат"}><input name="sourceCrs" value="EPSG:4326" readOnly /></Field>
          <Field label={t.source}><select name="sourceId" required>{sources.map(source => <option key={source.id} value={source.id}>{source.name}</option>)}</select></Field>
          <Field label={t.state}><select name="accuracy" defaultValue="approximate">{["official", "measured", "approximate"].map(value => <option key={value} value={value}>{label(value, lang)}</option>)}</select></Field>
          <Field label={t.attribution}><select name="relation" defaultValue="candidate"><option value="candidate">{label("candidate", lang)}</option><option value="confirmed">{label("confirmed", lang)}</option></select></Field>
        </div>
        <Field label={lang === "kz" ? "GeoJSON файлы, 3 МБ дейін, немесе төменде мәтін" : "Файл GeoJSON до 3 МБ или текст ниже"}><input name="geometryFile" type="file" accept=".geojson,.json,application/geo+json,application/json" /></Field>
        <Field label={lang === "kz" ? "GeoJSON, координаттар: бойлық, ендік" : "GeoJSON, координаты: долгота, широта"}><textarea name="geojson" maxLength={3000000} /></Field>
        <Field label={lang === "kz" ? "Алу әдісі және дәлдік негізі" : "Способ получения и основание точности"}><textarea name="method" required maxLength={2000} /></Field>
        <ReasonField lang={lang} />
      </AdminForm>
    </Panel>
  </main>;
}
