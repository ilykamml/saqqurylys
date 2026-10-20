import { getAdminProjects, getMaterial, getProject, getRegions, getSources, searchStaffMaterials } from "@saq/db";
import type { StaffMaterialSearchResult } from "@saq/db";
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
  const selectedProjectId = one(query.subject) ?? one(query.project);
  const subjectType = ["project", "company", "material"].includes(one(query.subjectType) ?? "") ? one(query.subjectType)! : "project";
  const materialSearch = one(query.materialSearch) ?? "";
  const projectSearch = one(query.projectSearch) ?? "";
  const returnTo = href("/work/materials", lang, { material: selectedId, subject: selectedProjectId, subjectType, materialSearch, projectSearch });
  const materialSearchTask: Promise<{ matches: StaffMaterialSearchResult[]; error: boolean }> = materialSearch.trim().length >= 2
    ? searchStaffMaterials(staff, materialSearch).then(matches => ({ matches, error: false })).catch(() => ({ matches: [], error: true }))
    : Promise.resolve({ matches: [], error: false });
  const [catalogue, sources, regions, selected, contextualProject, materialSearchResult] = await Promise.all([
    getAdminProjects(staff, { includeHistory: true, pageSize: 100, ...(projectSearch ? { q: projectSearch } : {}) }),
    getSources(),
    getRegions(),
    selectedId ? getMaterial(selectedId, { readingActor: staff }) : Promise.resolve(null),
    selectedProjectId ? getProject(selectedProjectId) : Promise.resolve(null),
    materialSearchTask,
  ]);
  const materialMatches = materialSearchResult.matches;
  const selectedProject = catalogue.items.find(project => project.id === selectedProjectId) ?? contextualProject;
  const regionLabel = (regionId: string) => {
    const region = regions.find(item => item.id === regionId);
    if (!region) return "";
    const parent = regions.find(item => item.id === region.parentId);
    const name = lang === "kz" ? region.nameKk : region.name;
    const parentName = parent ? (lang === "kz" ? parent.nameKk : parent.name) : "";
    return parentName ? `${name} — ${parentName}` : name;
  };
  return <main id="main" lang={lang === "kz" ? "kk" : "ru"}>
    <h1>{t.materials}</h1>
    <AdminNotice query={query} lang={lang} />
    <Panel title={t.addMaterial}>
      <div id="manual-intake" />
      <p className="muted">{lang === "kz" ? "Мәтін, PDF/TXT файлы немесе URL мекенжайын қосыңыз. Атауы мен түрі уақытша анықталады және өңдеу кезінде нақтылануы мүмкін." : "Добавьте текст, PDF/TXT-файл или URL. Название и тип можно предварительно определить здесь; обработка уточнит их при получении."}</p>
      {!one(query.subject) && <form method="get" className="inline-controls">
        <input type="hidden" name="lang" value={lang} />
        <input type="hidden" name="material" value={selectedId ?? ""} />
        <Field label={lang === "kz" ? "Жобаны атауы бойынша табу" : "Найти ЖК по названию"}><input type="search" name="projectSearch" minLength={2} defaultValue={projectSearch} placeholder={lang === "kz" ? "Атауы" : "Название"} /></Field>
        <button>{t.details}</button>
      </form>}
      {projectSearch && catalogue.total > catalogue.items.length && <p className="muted">{lang === "kz" ? `Алғашқы ${catalogue.items.length} / ${catalogue.total} нәтиже көрсетілді. Атауын нақтылаңыз.` : `Показаны первые ${catalogue.items.length} из ${catalogue.total}. Уточните название.`}</p>}
      {projectSearch && <form method="get" className="inline-controls">
        <input type="hidden" name="lang" value={lang} />
        <input type="hidden" name="projectSearch" value={projectSearch} />
        <input type="hidden" name="material" value={selectedId ?? ""} />
        <Field label={lang === "kz" ? "Жобаны таңдаңыз" : "Выберите ЖК"}><select name="project" defaultValue={selectedProjectId ?? ""}><option value="">{lang === "kz" ? "Байланыстырмау" : "Не связывать"}</option>{catalogue.items.map(project => <option key={project.id} value={project.id}>{project.name}{project.address ? ` · ${project.address}` : ""}{project.city ? ` · ${project.city}` : ""}</option>)}</select></Field>
        <button>{lang === "kz" ? "Таңдау" : "Выбрать"}</button>
      </form>}
      {selectedProject && !one(query.subject) && <p className="muted">{lang === "kz" ? "Таңдалған ЖК:" : "Выбранный ЖК:"} {selectedProject.name}{selectedProject.address ? ` · ${selectedProject.address}` : ""}</p>}
      <AdminForm endpoint="/api/work" action="material-add" csrf={staff.csrf} returnTo={returnTo} lang={lang} submitLabel={t.addMaterial}>
        {selectedProjectId && <>
          <input type="hidden" name="subjectType" value="project" />
          <input type="hidden" name="subjectId" value={selectedProjectId} />
          {one(query.subject) && <input type="hidden" name="cardIntake" value="1" />}
          {one(query.subject) && <input type="hidden" name="basis" value={lang === "kz" ? "Материал қызметкер ЖК карточкасынан қосты" : "Материал добавлен сотрудником из карточки ЖК"} />}
        </>}
        {selectedId && <input type="hidden" name="materialId" value={selectedId} />}
        <div className="form-grid">
          <Field label={`${t.name} (${lang === "kz" ? "қосымша" : "необязательно"})`}><input name="title" maxLength={500} defaultValue={selected?.title ?? ""} placeholder={lang === "kz" ? "Файлдан, мәтіннен немесе URL-ден анықталады" : "Определится по файлу, тексту или URL"} /></Field>
          <Field label={lang === "kz" ? "Алдын ала түрі" : "Предварительный тип"}><select name="kind" defaultValue={selected?.kind ?? "document"}>{["document", "advertisement", "news", "telegram", "court_act", "official_notice", "law", "observation"].map(kind => <option key={kind} value={kind}>{label(kind, lang)}</option>)}</select></Field>
          <Field label={t.source}><select name="sourceId" defaultValue={selected?.sourceId ?? ""}><option value="">{lang === "kz" ? "Қолмен енгізу" : "Ручной ввод"}</option>{sources.map(source => <option key={source.id} value={source.id}>{source.name}</option>)}</select></Field>
          <Field label={t.actor}><input name="author" maxLength={300} defaultValue={selected?.author ?? ""} /></Field>
          <Field label={t.reportLanguage}><select name="language" defaultValue={selected?.language === "kk" ? "kk" : "ru"}><option value="ru">Русский</option><option value="kk">Қазақша</option></select></Field>
          <Field label={t.issuedDate}><input type="date" name="sourceCreatedAt" /></Field>
          <Field label={t.publicationDate}><input type="date" name="publishedAt" /></Field>
        </div>
        <Field label={t.sourceUrl}><input name="url" type="url" maxLength={3000} placeholder="https://" defaultValue={selected?.url ?? ""} /></Field>
        <Field label={lang === "kz" ? "PDF немесе TXT файлы, 15 МБ дейін" : "Файл PDF или TXT, до 15 МБ"}><input type="file" name="file" accept="application/pdf,text/plain,.pdf,.txt" /></Field>
        <Field label={t.text}><textarea name="text" maxLength={500000} /></Field>
        <p className="muted">{lang === "kz" ? "Файл қосылса, бұл мәтін қызметкердің бөлек ескертпесі ретінде сақталады, дереккөз мәтініне қосылмайды. Файлсыз ол материал мәтіні болады." : "Если приложен файл, этот текст сохранится отдельно как заметка аналитика и не станет текстом источника. Без файла он будет текстом материала."}</p>
        <details><summary>{lang === "kz" ? "Құжаттың түріне қарай қосымша мәліметтер" : "Дополнительные сведения по типу документа"}</summary>
          <fieldset><legend>{lang === "kz" ? "Сот материалы" : "Судебный материал"}</legend><div className="form-grid">
            <Field label={lang === "kz" ? "Іс нөмірі" : "Номер дела"}><input name="courtCaseNumber" maxLength={200} /></Field>
            <Field label={lang === "kz" ? "Компанияның рөлі" : "Роль компании"}><input name="courtCompanyRole" maxLength={200} /></Field>
            <Field label={lang === "kz" ? "Дау мәні" : "Предмет спора"}><input name="courtSubject" maxLength={1000} /></Field>
            <Field label={lang === "kz" ? "Сот сатысы" : "Инстанция"}><input name="courtInstance" maxLength={200} /></Field>
            <Field label={lang === "kz" ? "Нәтиже" : "Исход"}><input name="courtOutcome" maxLength={1000} /></Field>
            <Field label={lang === "kz" ? "Заңды күшіне енуі" : "Вступление в силу"}><select name="courtEffective" defaultValue=""><option value="">{lang === "kz" ? "Белгісіз" : "Не установлено"}</option><option value="true">{lang === "kz" ? "Иә" : "Да"}</option><option value="false">{lang === "kz" ? "Жоқ" : "Нет"}</option></select></Field>
            <Field label={lang === "kz" ? "Шағымдану" : "Обжалование"}><input name="courtAppeal" maxLength={500} /></Field>
          </div></fieldset>
          <fieldset><legend>{lang === "kz" ? "Рәсім немесе хабарлама" : "Процедура или уведомление"}</legend><div className="form-grid">
            <Field label={lang === "kz" ? "Орган немесе тапсырыс беруші" : "Орган или заказчик"}><input name="procedureAuthority" maxLength={500} /></Field>
            <Field label={lang === "kz" ? "Рәсім түрі" : "Вид процедуры"}><input name="procedureType" maxLength={500} /></Field>
            <Field label={lang === "kz" ? "Құжаттағы жоба атауы" : "Проектное наименование в документе"}><input name="procedureProjectName" maxLength={500} /></Field>
            <Field label={lang === "kz" ? "Жер телімі" : "Участок"}><input name="procedureParcel" maxLength={500} /></Field>
            <Field label={lang === "kz" ? "Нәтиже" : "Результат"}><input name="procedureResult" maxLength={1000} /></Field>
          </div></fieldset>
          <fieldset><legend>{lang === "kz" ? "Жарияланым" : "Публикация"}</legend><div className="form-grid">
            <Field label={lang === "kz" ? "Арна немесе аккаунт" : "Канал или аккаунт"}><input name="publicationAccount" maxLength={500} /></Field>
            <Field label={lang === "kz" ? "Жарияланымның сыртқы нөмірі" : "Внешний номер публикации"}><input name="publicationExternalId" maxLength={500} /></Field>
            <Field label={lang === "kz" ? "Жарияланым түрі" : "Тип публикации"}><input name="publicationMessageType" maxLength={200} /></Field>
            <Field label={lang === "kz" ? "Алғашқы көрсетілім күні" : "Дата первого показа"}><input name="publicationFirstShownAt" maxLength={100} /></Field>
            <Field label={lang === "kz" ? "Соңғы көрсетілім күні" : "Дата последнего показа"}><input name="publicationLastShownAt" maxLength={100} /></Field>
            <Field label={lang === "kz" ? "Белсенділігі бақыланған күн" : "Дата наблюдения активности"}><input name="publicationActiveObservedAt" maxLength={100} /></Field>
          </div></fieldset>
          {selectedProjectId && contextualProject && <>
            <Field label={lang === "kz" ? "Жобаның бөлігі" : "Часть ЖК"}><select name="partIds" defaultValue=""><option value="">{lang === "kz" ? "Барлық ЖК" : "Весь ЖК"}</option>{contextualProject.parts.map(part => <option key={part.id} value={part.id}>{part.name}</option>)}</select></Field>
            <Field label={lang === "kz" ? "Байланысты заңды тұлға" : "Связанное юридическое лицо"}><select name="legalEntityId" defaultValue=""><option value="">{lang === "kz" ? "Көрсетілмеген" : "Не указано"}</option>{contextualProject.participants.filter(participant => participant.confirmed && participant.legalEntityName).map(participant => <option key={participant.legalEntityId} value={participant.legalEntityId}>{participant.legalEntityName}</option>)}</select></Field>
          </>}
          <Field label={t.attribution}><textarea name="basis" maxLength={2000} /></Field>
          <ReasonField lang={lang} />
        </details>
      </AdminForm>
      <p className="muted">{lang === "kz" ? "Сілтеме файлдың сәтті алынғанын білдірмейді. Алу мен өңдеу күйі тапсырмаларда көрсетіледі. Белгісіз құжат күні бос қалады." : "Ссылка не означает успешную загрузку. Получение и обработка отражаются в задачах. Неизвестная дата документа остается пустой."}</p>
    </Panel>
    <Panel title={t.linkMaterial}>
      <form method="get" className="inline-controls">
        <input type="hidden" name="lang" value={lang} />
        <input type="hidden" name="subject" value={selectedProjectId ?? ""} />
        <input type="hidden" name="subjectType" value={subjectType} />
        <Field label={lang === "kz" ? "Материалды атауы/дереккөзі бойынша табу" : "Найти материал по названию или источнику"}><input type="search" name="materialSearch" minLength={2} defaultValue={materialSearch} /></Field>
        <button>{t.details}</button>
      </form>
      {materialSearch && materialSearch.trim().length < 2 && <p className="muted">{lang === "kz" ? "Кемінде 2 таңба енгізіңіз." : "Введите не менее двух символов."}</p>}
      {materialSearchResult.error && <p className="notice" role="alert">{lang === "kz" ? "Материалдарды іздеу мүмкін болмады. Қайталап көріңіз." : "Не удалось выполнить поиск материалов. Попробуйте ещё раз."}</p>}
      {!materialSearchResult.error && materialSearch.trim().length >= 2 && materialMatches.length === 0 && <p className="muted">{lang === "kz" ? "Материал табылмады." : "Материалы не найдены."}</p>}
      {materialMatches.length === 20 && <p className="muted">{lang === "kz" ? "20-ға дейін нәтиже көрсетілген. Іздеуді нақтылаңыз." : "Показаны до 20 материалов. Уточните запрос."}</p>}
      {materialMatches.length > 0 && <form method="get" className="inline-controls">
        <input type="hidden" name="lang" value={lang} />
        <input type="hidden" name="materialSearch" value={materialSearch} />
        <input type="hidden" name="subject" value={selectedProjectId ?? ""} />
        <Field label={lang === "kz" ? "Таңдаңыз" : "Выберите материал"}><select name="material" defaultValue={selectedId ?? ""}><option value="">{lang === "kz" ? "Материалды таңдау" : "Выбрать материал"}</option>{materialMatches.map(material => <option key={material.id} value={material.id}>{material.title} · {material.sourceName}{material.date ? ` · ${material.dateKind === "published" ? (lang === "kz" ? "жарияланған" : "опубликован") : (lang === "kz" ? "алынған" : "получен")} ${material.date}` : ""}</option>)}</select></Field>
        <button>{lang === "kz" ? "Қарау" : "Открыть"}</button>
      </form>}
      {selected && <>
        <h3><a href={href(`/materials/${encodeURIComponent(selected.id)}`, lang)}>{selected.title}</a></h3>
        {selected.links.map(link => <Metadata key={link.id} rows={[{ label: t.scope, value: `${label(link.subject.type, lang)}: ${link.subject.type === "project" ? catalogue.items.find(project => project.id === link.subject.id)?.name ?? (selectedProject?.id === link.subject.id ? selectedProject.name : "ЖК") : link.subject.type}` }, { label: t.attribution, value: link.basis }, { label: t.state, value: label(link.confirmed ? "confirmed" : "unverified", lang) }]} />)}
        <AdminForm endpoint="/api/work" action="material-link" csrf={staff.csrf} returnTo={returnTo} lang={lang} submitLabel={t.save}>
          <input type="hidden" name="materialId" value={selected.id} />
          <input type="hidden" name="subjectType" value="project" />
          <div className="form-grid">
            <Field label={lang === "kz" ? "Ауыстырылатын байланыс" : "Заменяемая связь"}><select name="replaceLinkId" defaultValue=""><option value="">{lang === "kz" ? "Байланысты ауыстырмау" : "Не заменять связь"}</option>{selected.links.map(link => <option key={link.id} value={link.id}>{link.subject.type === "project" ? catalogue.items.find(project => project.id === link.subject.id)?.name ?? (lang === "kz" ? "ЖК" : "ЖК") : label(link.subject.type, lang)} · {link.basis}</option>)}</select></Field>
            <Field label={lang === "kz" ? "ЖК" : "ЖК для связи"}><select name="subjectId" required defaultValue={selectedProjectId ?? ""}><option value="">{lang === "kz" ? "ЖК таңдаңыз" : "Выберите ЖК"}</option>{selectedProject && !catalogue.items.some(project => project.id === selectedProject.id) && <option value={selectedProject.id}>{selectedProject.name}{selectedProject.address ? ` · ${selectedProject.address}` : ""}</option>}{catalogue.items.map(project => <option key={project.id} value={project.id}>{project.name}{project.address ? ` · ${project.address}` : ""}</option>)}</select></Field>
          </div>
          <label className="check"><input name="confirmed" type="checkbox" />{label("confirmed", lang)}</label>
          <Field label={t.attribution}><textarea name="basis" required maxLength={2000} defaultValue={one(query.subject) ? (lang === "kz" ? "Материал қызметкер ЖК карточкасынан қосты" : "Материал добавлен сотрудником из карточки ЖК") : ""} /></Field>
          <ReasonField lang={lang} />
        </AdminForm>
      </>}
    </Panel>
    <Panel title={t.refresh}>
      <p className="muted">{t.jobHint}</p>
      <AdminForm endpoint="/api/work" action="refresh" csrf={staff.csrf} returnTo={returnTo} lang={lang} submitLabel={t.refresh}>
        <div className="form-grid">
          <Field label={t.action}><select name="kind" defaultValue="fetch">{["discovery", "fetch", "extract", "analysis", "history", "nightly"].map(kind => <option value={kind} key={kind}>{label(kind === "analysis" ? "analysis_job" : kind, lang)}</option>)}</select></Field>
          <input type="hidden" name="subjectType" value="material" />
          <Field label={lang === "kz" ? "Материалды іздеу" : "Материал для задания"}><select name="subjectId" defaultValue={selectedId ?? ""}><option value="">{lang === "kz" ? "Материал таңдалмаған" : "Материал не выбран"}</option>{selected && !materialMatches.some(material => material.id === selected.id) && <option value={selected.id}>{selected.title} · {selected.sourceName}</option>}{materialMatches.map(material => <option key={material.id} value={material.id}>{material.title} · {material.sourceName}</option>)}</select></Field>
          <Field label={t.source}><input name="sourceName" list="material-sources" /></Field>
          <Field label={lang === "kz" ? "Өңір" : "Регион"}><input name="regionName" list="material-regions" /></Field>
        </div>
        <p className="muted">{lang === "kz" ? "Талдау үшін материал немесе компания таңдалған болуы керек. ЖК мәліметтері сақталған дереккөздерден жаңартылады." : "Для анализа выберите материал или компанию. Сведения ЖК обновляются по сохраненным источникам."}</p>
        <ReasonField lang={lang} />
      </AdminForm>
    </Panel>
    <datalist id="material-sources">{sources.map(source => <option key={source.id} value={source.name} />)}</datalist>
    <datalist id="material-regions">{regions.map(region => <option key={region.id} value={regionLabel(region.id)} />)}</datalist>
  </main>;
}
