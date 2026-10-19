import { AdminForm } from "@saq/ui";
import { ReasonField } from "./admin-fields";
import type { Language } from "../lib/i18n";

export function ProjectResearchControls({ canManage, managementUrl, materialUrl, csrf, projectId, archived, stopping, returnTo, lang }: {
  canManage: boolean; managementUrl?: string; materialUrl?: string; csrf: string; projectId: string; archived: boolean; stopping: boolean; returnTo: string; lang: Language;
}) {
  if (!canManage && !managementUrl && !materialUrl) return null;
  return <section className="project-action-dock" aria-label={lang === "kz" ? "ЖК әрекеттері" : "Действия с ЖК"}>
    {stopping && <p className="notice" role="status">{lang === "kz" ? "Тоқтату сұралды. Орындалып жатқан операциялар тоқтату сұрауын өңдеуде." : "Остановка запрошена. Выполняемые операции ещё обрабатывают отмену."}</p>}
    <div className="project-action-buttons">
      {materialUrl && <a className="button" href={materialUrl}>{lang === "kz" ? "Материал қосу" : "Добавить материал"}</a>}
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
