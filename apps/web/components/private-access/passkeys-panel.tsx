"use client";

import { useEffect, useRef, useState, type SubmitEvent } from "react";
import { browserSupportsWebAuthn, startRegistration, WebAuthnAbortService, type PublicKeyCredentialCreationOptionsJSON } from "@simplewebauthn/browser";
import { AccessRequestError, accessErrorMessage, accessRequest, type AccessIdentity } from "./access-client";
import styles from "./access.module.css";

type Credential = { id: string; label: string; createdAt: string; lastUsedAt: string | null };
type PasskeysData = { identity: AccessIdentity; credentials: Credential[] };
const dates = new Intl.DateTimeFormat("ru-RU", { dateStyle: "medium", timeStyle: "short" });

export function PasskeysPanel({ identity }: { identity: AccessIdentity }) {
  const [data, setData] = useState<PasskeysData | null>(null);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [label, setLabel] = useState("");
  const [supported, setSupported] = useState<boolean | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [phase, setPhase] = useState<"idle" | "options" | "authenticator" | "verify" | "success">("idle");
  const active = useRef<AbortController | null>(null);
  const errorElement = useRef<HTMLParagraphElement>(null);

  function fail(failure: unknown) {
    if (failure instanceof AccessRequestError && failure.status === 401) {
      window.location.assign("/login?next=%2Faccount%2Fpasskeys");
      return;
    }
    setError(accessErrorMessage(failure));
  }

  useEffect(() => {
    const controller = new AbortController();
    setSupported(window.isSecureContext && browserSupportsWebAuthn());
    accessRequest<PasskeysData>("/api/account/passkeys", undefined, controller.signal).then(setData).catch(failure => {
      if (!controller.signal.aborted) fail(failure);
    });
    return () => { controller.abort(); active.current?.abort(); WebAuthnAbortService.cancelCeremony(); };
  }, [identity.id]);
  useEffect(() => { if (error) errorElement.current?.focus(); }, [error]);

  async function add(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || active.current || !data || !supported) return;
    if (!label.trim()) { setError("Укажите название ключа доступа."); return; }
    const controller = new AbortController();
    active.current = controller;
    setBusy("add"); setError(""); setNotice(""); setPhase("options");
    try {
      const ceremony = await accessRequest<{ challengeId: string; options: PublicKeyCredentialCreationOptionsJSON }>("/api/auth/registration/options", { csrf: data.identity.csrf }, controller.signal);
      if (controller.signal.aborted) throw new DOMException("Cancelled", "AbortError");
      setPhase("authenticator");
      const response = await startRegistration({ optionsJSON: ceremony.options });
      if (controller.signal.aborted) throw new DOMException("Cancelled", "AbortError");
      setPhase("verify");
      const result = await accessRequest<{ ok: true }>("/api/auth/registration/verify", { challengeId: ceremony.challengeId, response, label: label.trim() });
      if (result.ok !== true) throw new Error("Unverified response");
      setPhase("success");
      // Registration issues a fresh session. Reload the server shell, including its CSRF-protected logout form.
      window.location.assign("/account/passkeys");
    } catch (failure) { fail(failure); setPhase("idle"); setBusy(null); }
    finally { active.current = null; }
  }

  async function revoke(credential: Credential) {
    if (busy || !data || !window.confirm(`Отозвать ключ «${credential.label}»? Все сессии, открытые этим ключом, будут завершены.`)) return;
    setBusy(credential.id); setError(""); setNotice("");
    try {
      await accessRequest<{ ok: true }>("/api/account/passkeys/revoke", { credentialId: credential.id, csrf: data.identity.csrf });
      setData(await accessRequest<PasskeysData>("/api/account/passkeys"));
      setNotice("Ключ доступа отозван. Связанные с ним сессии завершены.");
    } catch (failure) { fail(failure); }
    finally { setBusy(null); }
  }

  return <main id="main" className={styles.management} aria-busy={!!busy}>
    <h1>Мои ключи доступа</h1>
    <p className={styles.identity}>{identity.name}, {identity.email}</p>
    <p className={styles.lead}>Добавьте запасной личный ключ, пока доступно текущее устройство. Отзыв ключа завершает открытые с ним сессии; сервер не позволит удалить последний рабочий ключ последнего администратора.</p>
    {error && <p ref={errorElement} className={styles.error} role="alert" tabIndex={-1}>{error}</p>}
    {notice && <p className={styles.success} role="status">{notice}</p>}
    <section className={styles.section} aria-labelledby="passkeys-list"><h2 id="passkeys-list">Зарегистрированные ключи</h2>
      {!data && !error && <p className={styles.empty} role="status">Загружаем ключи доступа…</p>}
      {!data && error && <button type="button" className={styles.secondary} onClick={() => window.location.reload()}>Повторить загрузку</button>}
      {data && (data.credentials.length ? <ul className={styles.list}>{data.credentials.map(credential => <li key={credential.id} className={styles.item}>
        <div className={styles.itemBody}><strong className={styles.itemTitle}>{credential.label}</strong><p>Создан: <time dateTime={credential.createdAt}>{dates.format(new Date(credential.createdAt))}</time></p><p>Последний вход: {credential.lastUsedAt ? <time dateTime={credential.lastUsedAt}>{dates.format(new Date(credential.lastUsedAt))}</time> : "ещё не использован"}</p></div>
        <button type="button" className={styles.revoke} disabled={!!busy} onClick={() => revoke(credential)} aria-label={`Отозвать ключ «${credential.label}»`}>{busy === credential.id ? "Отзываем…" : "Отозвать"}</button>
      </li>)}</ul> : <p className={styles.empty}>Действующих ключей доступа нет.</p>)}
    </section>
    <section className={styles.section} aria-labelledby="passkeys-add"><h2 id="passkeys-add">Добавить ключ доступа</h2>
      {supported === false && <p className={styles.error}>Добавление требует браузер с поддержкой WebAuthn и защищённый адрес HTTPS (или localhost).</p>}
      <form onSubmit={add} className={styles.form}>
        <label>Название ключа<input name="label" value={label} onChange={event => setLabel(event.target.value)} maxLength={100} required disabled={!!busy} autoComplete="off" aria-describedby="add-key-hint" /><span className={styles.hint} id="add-key-hint">Например, рабочий ноутбук или запасной аппаратный ключ.</span></label>
        <button type="submit" disabled={!!busy || !data || !supported}>Добавить ключ доступа</button>
        {(phase === "options" || phase === "authenticator") && <button type="button" className={styles.cancelButton} onClick={() => { active.current?.abort(); WebAuthnAbortService.cancelCeremony(); }}>Отменить</button>}
        <p className={styles.status} role="status">{phase === "options" ? "Подготовка запроса…" : phase === "authenticator" ? "Подтвердите создание ключа в окне устройства…" : phase === "verify" ? "Проверяем ключ на сервере…" : phase === "success" ? "Ключ добавлен. Обновляем сессию…" : ""}</p>
      </form>
    </section>
    <section className={styles.section} aria-labelledby="session-notice"><h2 id="session-notice">О сессии</h2><p className={styles.lead}>Сессия не ограничена временем работы. Для немедленного завершения используйте «Выйти»; администратор также может отозвать доступ. Новая вкладка того же профиля браузера может использовать текущую сессию; закрытие вкладки и восстановление браузера не гарантируют выход.</p></section>
  </main>;
}
