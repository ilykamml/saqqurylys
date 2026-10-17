"use client";

import { useEffect, useRef, useState, type SubmitEvent } from "react";
import { AccessRequestError, accessErrorMessage, accessRequest, type AccessIdentity } from "./access-client";
import styles from "./access.module.css";

type AccessUser = { id: string; name: string; email: string; role: "admin" | "analyst"; disabledAt: string | null; createdAt: string; credentialCount: number };
type Invitation = { id: string; userId: string; name: string; email: string; role: "admin" | "analyst"; purpose: "signup" | "bootstrap" | "re-enrolment"; createdAt: string; expiresAt: string; consumedAt: string | null; revokedAt: string | null };
type UsersData = { identity: AccessIdentity; users: AccessUser[] };
type InvitationsData = { identity: AccessIdentity; invitations: Invitation[] };
type AccessData = UsersData & { invitations: Invitation[] };
const dates = new Intl.DateTimeFormat("ru-RU", { dateStyle: "medium", timeStyle: "short" });

export function AccessPanel({ identity }: { identity: AccessIdentity }) {
  const [data, setData] = useState<AccessData | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [secret, setSecret] = useState<{ id: string; url: string } | null>(null);
  const [copyNotice, setCopyNotice] = useState("");
  const errorElement = useRef<HTMLParagraphElement>(null);
  const invitationLink = useRef<HTMLTextAreaElement>(null);

  function fail(failure: unknown) {
    if (failure instanceof AccessRequestError && failure.status === 401) {
      window.location.assign("/login?next=%2Fadmin%2Faccess");
      return;
    }
    setError(accessErrorMessage(failure));
  }

  async function load(signal?: AbortSignal) {
    const [users, invitations] = await Promise.all([
      accessRequest<UsersData>("/api/admin/access/users", undefined, signal),
      accessRequest<InvitationsData>("/api/admin/access/invitations", undefined, signal),
    ]);
    setData({ ...users, invitations: invitations.invitations });
  }

  useEffect(() => {
    const controller = new AbortController();
    load(controller.signal).catch(failure => { if (!controller.signal.aborted) fail(failure); });
    return () => controller.abort();
  }, [identity.id]);
  useEffect(() => { if (error) errorElement.current?.focus(); }, [error]);
  useEffect(() => { if (secret) { invitationLink.current?.focus(); invitationLink.current?.select(); } }, [secret]);

  async function createInvitation(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || !data) return;
    const form = event.currentTarget;
    const fields = new FormData(form);
    setBusy("create"); setError(""); setNotice(""); setCopyNotice("");
    try {
      const result = await accessRequest<{ invitationURL: string; invitation: Invitation }>("/api/admin/access/invitations", {
        name: fields.get("name"), email: fields.get("email"), role: fields.get("role"), csrf: data.identity.csrf,
      });
      setSecret({ id: result.invitation.id, url: result.invitationURL });
      setData({ ...data, invitations: [result.invitation, ...data.invitations] });
      setNotice("Приглашение создано. Скопируйте одноразовую ссылку и передайте её адресату по доверенному каналу.");
      form.reset();
    } catch (failure) { fail(failure); }
    finally { setBusy(null); }
  }

  async function revokeInvitation(invitation: Invitation) {
    if (busy || !data || !window.confirm(`Отозвать приглашение для ${invitation.name} (${invitation.email})?`)) return;
    setBusy(invitation.id); setError(""); setNotice("");
    try {
      await accessRequest<{ ok: true }>("/api/admin/access/invitations/revoke", { invitationId: invitation.id, csrf: data.identity.csrf });
      if (secret?.id === invitation.id) { setSecret(null); setCopyNotice(""); }
      const result = await accessRequest<InvitationsData>("/api/admin/access/invitations");
      setData({ ...data, identity: result.identity, invitations: result.invitations });
      setNotice("Приглашение отозвано. Его ссылка больше не даёт доступ.");
    } catch (failure) { fail(failure); }
    finally { setBusy(null); }
  }

  async function revokeUser(user: AccessUser) {
    if (busy || !data || !window.confirm(`Закрыть доступ для ${user.name} (${user.email})? Все ключи и сессии этой учётной записи будут отозваны.`)) return;
    setBusy(user.id); setError(""); setNotice("");
    try {
      await accessRequest<{ ok: true }>("/api/admin/access/users/revoke", { userId: user.id, csrf: data.identity.csrf });
      if (user.id === identity.id) { window.location.assign("/login"); return; }
      await load();
      setNotice("Доступ пользователя закрыт. Все его ключи и сессии отозваны.");
    } catch (failure) { fail(failure); }
    finally { setBusy(null); }
  }

  return <main id="main" className={styles.management} aria-busy={!!busy}>
    <h1>Пользователи и приглашения</h1>
    <p className={styles.lead}>Доступ к платформе выдаётся только по одноразовому приглашению. Учётная запись становится действующей после настоящей регистрации ключа доступа. Отзыв пользователя закрывает все его сессии и ключи.</p>
    {error && <p ref={errorElement} className={styles.error} role="alert" tabIndex={-1}>{error}</p>}
    {notice && <p className={styles.success} role="status">{notice}</p>}
    {!data && !error && <p className={styles.empty} role="status">Загружаем пользователей и приглашения…</p>}
    {!data && error && <button type="button" className={styles.secondary} onClick={() => window.location.reload()}>Повторить загрузку</button>}
    <section className={styles.section} aria-labelledby="invite-create"><h2 id="invite-create">Пригласить пользователя</h2>
      <form onSubmit={createInvitation} className={styles.form}>
        <label>Имя<input name="name" required maxLength={100} autoComplete="off" disabled={!!busy || !data} /></label>
        <label>Электронная почта<input name="email" type="email" required maxLength={254} autoComplete="off" disabled={!!busy || !data} /></label>
        <label>Роль<select name="role" defaultValue="analyst" disabled={!!busy || !data}><option value="analyst">Аналитик</option><option value="admin">Администратор</option></select></label>
        <button type="submit" disabled={!!busy || !data}>{busy === "create" ? "Создаём приглашение…" : "Создать приглашение"}</button>
      </form>
      {secret && <div className={styles.invitationSecret}><h3>Одноразовая ссылка</h3><label htmlFor="invitation-url">Ссылка для нового пользователя<textarea id="invitation-url" ref={invitationLink} value={secret.url} readOnly spellCheck={false} autoComplete="off" aria-describedby="invitation-secret-hint" onFocus={event => event.target.select()} /></label><p id="invitation-secret-hint">Скопируйте ссылку сейчас: после перезагрузки она не показывается повторно и не сохраняется в браузерном хранилище. Открытие ссылки не расходует приглашение.</p><button type="button" onClick={async () => {
        try { await navigator.clipboard.writeText(secret.url); setCopyNotice("Ссылка скопирована."); }
        catch { invitationLink.current?.focus(); invitationLink.current?.select(); setCopyNotice("Автоматическое копирование недоступно. Скопируйте выделенную ссылку вручную."); }
      }}>Скопировать ссылку</button><p role="status">{copyNotice}</p></div>}
    </section>
    <section className={styles.section} aria-labelledby="users-list"><h2 id="users-list">Пользователи</h2>
      {data && (data.users.length ? <ul className={styles.list}>{data.users.map(user => <li className={styles.item} key={user.id}>
        <div className={styles.itemBody}><strong className={styles.itemTitle}>{user.name}{user.id === identity.id ? " — вы" : ""}</strong><p>{user.email} · {user.role === "admin" ? "Администратор" : "Аналитик"}</p><p>Создан: <time dateTime={user.createdAt}>{dates.format(new Date(user.createdAt))}</time> · действующих ключей: {user.credentialCount}</p><p>{user.disabledAt ? <>Доступ закрыт: <time dateTime={user.disabledAt}>{dates.format(new Date(user.disabledAt))}</time></> : "Доступ открыт"}</p></div>
        {!user.disabledAt && <button type="button" className={styles.revoke} disabled={!!busy} onClick={() => revokeUser(user)} aria-label={`Закрыть доступ для ${user.name}`}>{busy === user.id ? "Закрываем доступ…" : "Закрыть доступ"}</button>}
      </li>)}</ul> : <p className={styles.empty}>Зарегистрированных пользователей нет.</p>)}
    </section>
    <section className={styles.section} aria-labelledby="invitations-list"><h2 id="invitations-list">Приглашения</h2>
      {data && (data.invitations.length ? <ul className={styles.list}>{data.invitations.map(invitation => {
        const expired = Date.parse(invitation.expiresAt) <= Date.now();
        const status = invitation.consumedAt ? "Использовано" : invitation.revokedAt ? "Отозвано" : expired ? "Срок истёк" : "Ожидает регистрации";
        return <li className={styles.item} key={invitation.id}><div className={styles.itemBody}><strong className={styles.itemTitle}>{invitation.name}</strong><p>{invitation.email} · {invitation.role === "admin" ? "Администратор" : "Аналитик"}</p><p>{status} · {invitation.purpose === "re-enrolment" ? "Восстановление по приглашению оператора" : invitation.purpose === "bootstrap" ? "Первый администратор" : "Новый пользователь"}</p><p>Создано: <time dateTime={invitation.createdAt}>{dates.format(new Date(invitation.createdAt))}</time></p><p>Действует до: <time dateTime={invitation.expiresAt}>{dates.format(new Date(invitation.expiresAt))}</time></p></div>
          {!invitation.consumedAt && !invitation.revokedAt && !expired && <button type="button" className={styles.revoke} disabled={!!busy} onClick={() => revokeInvitation(invitation)} aria-label={`Отозвать приглашение для ${invitation.name}`}>{busy === invitation.id ? "Отзываем…" : "Отозвать"}</button>}
        </li>;
      })}</ul> : <p className={styles.empty}>Приглашений нет.</p>)}
    </section>
  </main>;
}
