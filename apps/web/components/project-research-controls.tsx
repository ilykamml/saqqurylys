import { AdminForm } from "@saq/ui";
import { ReasonField } from "./admin-fields";
import type { Language } from "../lib/i18n";

export function ProjectResearchControls({ canManage, managementUrl, csrf, projectId, archived, stopping, returnTo, lang }: {
  canManage: boolean; managementUrl?: string; csrf: string; projectId: string; archived: boolean; stopping: boolean; returnTo: string; lang: Language;
}) {
  if (!canManage) return managementUrl ? <p><a className="button button-secondary" href={managementUrl}>{lang === "kz" ? "Жинауды және каталогты басқару" : "Управление сбором и каталогом"} →</a></p> : null;
  return <section aria-label={lang === "kz" ? "ЖК басқару" : "Управление ЖК"}>
    {stopping && <p className="notice" role="status">{lang === "kz" ? "Тоқтату сұралды. Орындалып жатқан операциялар тоқтату сұрауын өңдеуде." : "Остановка запрошена. Выполняемые операции ещё обрабатывают отмену."}</p>}
    {!archived && <AdminForm action="project-stop" csrf={csrf} returnTo={returnTo} lang={lang}>
      <input type="hidden" name="projectId" value={projectId} />
      <ReasonField lang={lang} />
      <div className="actions">
        <button type="submit" disabled={stopping}>{lang === "kz" ? "Жинауды тоқтату" : "Остановить сбор"}</button>
        <button type="submit" formAction="/api/admin/project-archive">{lang === "kz" ? "ЖК-ны каталогтан алып тастау" : "Убрать ЖК из каталога"}</button>
      </div>
      <p className="muted">{lang === "kz" ? "Каталогтан алып тастау осы ЖК жинауын да тоқтатады. Материалдар, компаниялар мен тарих сақталады. Осы ЖК үшін жаңа тапсырма беруге болады." : "Убрать из каталога — также остановить сбор этого ЖК. Материалы, компании и история сохраняются. Новое поручение для того же ЖК можно создать заново."}</p>
    </AdminForm>}
  </section>;
}
