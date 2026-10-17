import { getAdminProjects, getMaterial, getSources } from "@saq/db";
import { AdminForm, Field, Metadata, Panel } from "@saq/ui";
import { AdminNotice, ReasonField } from "../../../components/admin-fields";
import { requireStaff } from "../../../lib/auth";
import { dictionary, href, label, language, one, type SearchValues } from "../../../lib/i18n";

export default async function AdminMaterials({ searchParams }: { searchParams: Promise<SearchValues> }) {
  const staff = await requireStaff();
  const query = await searchParams;
  const lang = language(query.lang);
  const t = dictionary(lang);
  const selectedId = one(query.material);
  const subjectType = ["project", "company", "material"].includes(one(query.subjectType) ?? "") ? one(query.subjectType)! : "project";
  const returnTo = href("/work/materials", lang, { material: selectedId, subject: one(query.subject), subjectType });
  const [catalogue, sources, selected] = await Promise.all([
    getAdminProjects(staff, { includeHistory: true, pageSize: 100 }),
    getSources(),
    selectedId ? getMaterial(selectedId) : Promise.resolve(null),
  ]);
  return <main id="main" lang={lang === "kz" ? "kk" : "ru"}>
    <h1>{t.materials}</h1>
    <AdminNotice query={query} lang={lang} />
    <Panel title={t.addMaterial}>
      <AdminForm endpoint="/api/work" action="material-add" csrf={staff.csrf} returnTo={returnTo} lang={lang} submitLabel={t.addMaterial}>
        <Field label={lang === "kz" ? "Бұрынғы материал ID, жаңа нұсқа үшін ғана" : "ID существующего материала, только для новой версии"}>
          <input name="materialId" defaultValue={selectedId} />
        </Field>
        <div className="form-grid">
          <Field label={t.name}><input name="title" required maxLength={500} defaultValue={selected?.title ?? ""} /></Field>
          <Field label={t.materialType}><select name="kind" defaultValue={selected?.kind ?? "document"}>{["document", "advertisement", "news", "telegram", "court_act", "official_notice", "law", "observation"].map(kind => <option key={kind} value={kind}>{label(kind, lang)}</option>)}</select></Field>
          <Field label={t.source}><select name="sourceId" defaultValue={selected?.sourceId ?? ""}><option value="">{lang === "kz" ? "Қолмен енгізу" : "Ручной импорт"}</option>{sources.map(source => <option key={source.id} value={source.id}>{source.name}</option>)}</select></Field>
          <Field label={t.actor}><input name="author" maxLength={300} defaultValue={selected?.author ?? ""} /></Field>
          <Field label={t.reportLanguage}><select name="language" defaultValue={selected?.language === "kk" ? "kk" : "ru"}><option value="ru">Русский</option><option value="kk">Қазақша</option></select></Field>
          <Field label={t.rights}><select name="rights" defaultValue={selected?.rights ?? "metadata_only"}><option value="metadata_only">{label("metadata_only", lang)}</option><option value="public">{label("public", lang)}</option><option value="restricted">{label("restricted", lang)}</option></select></Field>
          <Field label={t.issuedDate}><input type="date" name="sourceCreatedAt" /></Field>
          <Field label={t.publicationDate}><input type="date" name="publishedAt" /></Field>
        </div>
        <Field label={t.sourceUrl}><input name="url" type="url" maxLength={3000} placeholder="https://" defaultValue={selected?.url ?? ""} /></Field>
        <Field label={lang === "kz" ? "PDF немесе TXT файлы, 15 МБ дейін" : "Файл PDF или TXT, до 15 МБ"}><input type="file" name="file" accept="application/pdf,text/plain,.pdf,.txt" /></Field>
        <Field label={t.text}><textarea name="text" maxLength={500000} /></Field>
        <details><summary>{lang === "kz" ? "Сот, рәсім немесе жарияланым туралы қосымша мәліметтер" : "Дополнительные сведения о суде, процедуре или публикации"}</summary>
          <Field label="JSON: court, procedure, publication"><textarea name="metadata" maxLength={32000} /></Field>
          <p className="muted">court: caseNumber, companyRole, subject, instance, outcome, effective, appeal. procedure: authority, procedure, projectName, parcel, result. publication: account, externalId, messageType, firstShownAt, lastShownAt, activeObservedAt.</p>
        </details>
        <div className="form-grid">
          <Field label={t.scope}><select name="subjectType" defaultValue={subjectType}><option value="project">{t.project}</option><option value="company">{t.company}</option><option value="material">{t.material}</option></select></Field>
          <Field label={lang === "kz" ? "Субъект ID, қажет болса" : "ID субъекта, если применимо"}><input name="subjectId" list="material-projects" defaultValue={one(query.subject)} /></Field>
          <Field label={t.partIds}><input name="partIds" /></Field>
          <Field label={lang === "kz" ? "Заңды тұлға ID, қажет болса" : "ID юридического лица, если применимо"}><input name="legalEntityId" /></Field>
        </div>
        <Field label={t.attribution}><textarea name="basis" maxLength={2000} /></Field>
        <ReasonField lang={lang} />
      </AdminForm>
      <p className="muted">{lang === "kz" ? "Сілтеме файлдың сәтті алынғанын білдірмейді. Алу мен өңдеу күйі тапсырмаларда көрсетіледі. Белгісіз құжат күні бос қалады." : "Ссылка не означает успешную загрузку. Получение и обработка отражаются в задачах. Неизвестная дата документа остается пустой."}</p>
    </Panel>
    <Panel title={t.linkMaterial}>
      <form method="get" className="inline-controls">
        <input type="hidden" name="lang" value={lang} />
        <input type="hidden" name="subject" value={one(query.subject) ?? ""} />
        <input type="hidden" name="subjectType" value={subjectType} />
        <Field label={t.materialId}><input name="material" defaultValue={selectedId} required /></Field>
        <button>{t.details}</button>
      </form>
      {selected && <>
        <h3><a href={href(`/materials/${encodeURIComponent(selected.id)}`, lang)}>{selected.title}</a></h3>
        {selected.links.map(link => <Metadata key={link.id} rows={[{ label: "ID", value: link.id }, { label: t.scope, value: `${label(link.subject.type, lang)}: ${link.subject.id}; ${link.partIds.join(", ")}` }, { label: t.attribution, value: link.basis }, { label: t.state, value: label(link.confirmed ? "confirmed" : "unverified", lang) }]} />)}
      </>}
      <AdminForm endpoint="/api/work" action="material-link" csrf={staff.csrf} returnTo={returnTo} lang={lang} submitLabel={t.save}>
        <div className="form-grid">
          <Field label={t.materialId}><input name="materialId" required defaultValue={selectedId} /></Field>
          <Field label={lang === "kz" ? "Ауыстырылатын байланыс ID, қажет болса" : "ID исправляемой связи, если применимо"}><input name="replaceLinkId" /></Field>
          <Field label={t.scope}><select name="subjectType" defaultValue={subjectType}><option value="project">{t.project}</option><option value="company">{t.company}</option><option value="material">{t.material}</option></select></Field>
          <Field label={lang === "kz" ? "Субъект ID" : "ID субъекта"}><input name="subjectId" required list="material-projects" defaultValue={one(query.subject)} /></Field>
          <Field label={t.partIds}><input name="partIds" /></Field>
          <Field label={lang === "kz" ? "Заңды тұлға ID, қажет болса" : "ID юридического лица, если применимо"}><input name="legalEntityId" /></Field>
        </div>
        <label className="check"><input name="confirmed" type="checkbox" />{label("confirmed", lang)}</label>
        <Field label={t.attribution}><textarea name="basis" required maxLength={2000} /></Field>
        <ReasonField lang={lang} />
      </AdminForm>
    </Panel>
    <Panel title={t.refresh}>
      <p className="muted">{t.jobHint}</p>
      <AdminForm endpoint="/api/work" action="refresh" csrf={staff.csrf} returnTo={returnTo} lang={lang} submitLabel={t.refresh}>
        <div className="form-grid">
          <Field label={t.action}><select name="kind" defaultValue="fetch">{["discovery", "fetch", "extract", "analysis", "history", "nightly"].map(kind => <option value={kind} key={kind}>{label(kind === "analysis" ? "analysis_job" : kind, lang)}</option>)}</select></Field>
          <Field label={t.scope}><select name="subjectType" defaultValue="material"><option value="material">{t.material}</option><option value="company">{t.company}</option><option value="project">{t.project}</option></select></Field>
          <Field label={lang === "kz" ? "Нысан ID" : "ID объекта"}><input name="subjectId" defaultValue={selectedId} /></Field>
          <Field label={t.source}><select name="sourceId"><option value="">{t.notEstablished}</option>{sources.map(source => <option value={source.id} key={source.id}>{source.name}</option>)}</select></Field>
          <Field label={lang === "kz" ? "Өңір ID, қажет болса" : "ID региона, если применимо"}><input name="regionId" /></Field>
        </div>
        <p className="muted">{lang === "kz" ? "Талдау үшін материал немесе компания ID көрсетіңіз. ЖК мәліметтері сақталған дереккөздерден жаңартылады." : "Для анализа укажите ID материала или компании. Сведения ЖК обновляются по сохранённым источникам."}</p>
        <ReasonField lang={lang} />
      </AdminForm>
    </Panel>
    <datalist id="material-projects">{catalogue.items.map(project => <option key={project.id} value={project.id}>{project.name}</option>)}</datalist>
  </main>;
}
