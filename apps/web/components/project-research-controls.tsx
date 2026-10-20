import { AdminForm, Field } from "@saq/ui";
import { ReasonField } from "./admin-fields";
import type { Language } from "../lib/i18n";

export function ProjectResearchControls({ canManage, managementUrl, materialUrl, csrf, projectId, archived, stopping, returnTo, lang }: {
  canManage: boolean; managementUrl?: string; materialUrl?: string; csrf: string; projectId: string; archived: boolean; stopping: boolean; returnTo: string; lang: Language;
}) {
  if (!canManage && !managementUrl && !materialUrl) return null;
  return <section className="project-action-dock" aria-label={lang === "kz" ? "ЖК әрекеттері" : "Действия с ЖК"}>
    {stopping && <p className="notice" role="status">{lang === "kz" ? "Тоқтату сұралды. Орындалып жатқан операциялар тоқтату сұрауын өңдеуде." : "Остановка запрошена. Выполняемые операции ещё обрабатывают отмену."}</p>}
    <div className="project-action-buttons">
      {materialUrl && <details className="project-material-add" name={`project-actions-${projectId}`}><summary className="button">{lang === "kz" ? "Материал қосу" : "Добавить материал"}</summary>
        <AdminForm endpoint="/api/work" action="material-add" csrf={csrf} returnTo={returnTo} lang={lang} submitLabel={lang === "kz" ? "Материал қосу" : "Добавить материал"} className="project-material-add-form">
          <input type="hidden" name="subjectType" value="project" />
          <input type="hidden" name="subjectId" value={projectId} />
          <input type="hidden" name="cardIntake" value="1" />
          <Field label={lang === "kz" ? "Мәтін" : "Текст"}><textarea name="text" maxLength={500000} /></Field>
          <Field label={lang === "kz" ? "Сілтеме" : "Ссылка"}><input name="url" type="url" maxLength={3000} placeholder="https://" /></Field>
          <Field label={lang === "kz" ? "Файл (PDF немесе TXT, 15 МБ дейін)" : "Файл (PDF или TXT, до 15 МБ)"}><input type="file" name="file" accept="application/pdf,text/plain,.pdf,.txt" /></Field>
          <p className="muted">{lang === "kz" ? "Сілтеме әдеттегі алу процесін бастайды. Файл болса, мәтін аналитиктің жеке жазбасы ретінде, файлсыз материал мәтіні ретінде сақталады." : "Ссылка запускает обычное получение. С файлом текст сохранится отдельно как заметка аналитика; без файла — как текст материала."}</p>
        </AdminForm>
      </details>}
      {!canManage && managementUrl && <a className="button button-secondary" href={managementUrl}>{lang === "kz" ? "Басқару" : "Управление"} →</a>}
      {canManage && !archived && <>
        <details className="project-action-confirm" name={`project-actions-${projectId}`}>
          <summary className="button button-secondary">{lang === "kz" ? "Тоқтату" : "Пауза"}</summary>
          <AdminForm action="project-stop" csrf={csrf} returnTo={returnTo} lang={lang}>
            <input type="hidden" name="projectId" value={projectId} />
            <ReasonField lang={lang} compact />
            <button type="submit" disabled={stopping}>{lang === "kz" ? "Жинауды тоқтату" : "Остановить сбор"}</button>
          </AdminForm>
        </details>
        <details className="project-action-confirm" name={`project-actions-${projectId}`}>
          <summary className="button button-secondary">{lang === "kz" ? "Алып тастау" : "Убрать"}</summary>
          <AdminForm action="project-archive" csrf={csrf} returnTo={returnTo} lang={lang}>
            <input type="hidden" name="projectId" value={projectId} />
            <ReasonField lang={lang} compact />
            <button type="submit">{lang === "kz" ? "ЖК-ны каталогтан алып тастау" : "Убрать ЖК из каталога"}</button>
            <p className="muted">{lang === "kz" ? "Жинау тоқтатылады. Материалдар мен тарих сақталады." : "Сбор будет остановлен. Материалы и история сохранятся."}</p>
          </AdminForm>
        </details>
      </>}
    </div>
  </section>;
}
