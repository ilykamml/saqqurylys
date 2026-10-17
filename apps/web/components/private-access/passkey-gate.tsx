"use client";

import { useEffect, useRef, useState, type SubmitEvent } from "react";
import { browserSupportsWebAuthn, startAuthentication, startRegistration, WebAuthnAbortService, type PublicKeyCredentialCreationOptionsJSON, type PublicKeyCredentialRequestOptionsJSON } from "@simplewebauthn/browser";
import { safeAccessDestination } from "../../lib/private-perimeter";
import { accessErrorMessage, accessRequest } from "./access-client";
import styles from "./access.module.css";

type Phase = "idle" | "options" | "authenticator" | "verify" | "success";
const copy = {
  ru: {
    private: "Внутренняя платформа", login: "Вход с ключом доступа", invite: "Принять приглашение",
    intro: "Подтвердите вход на своём устройстве или используйте аппаратный ключ.",
    inviteIntro: "Создайте личный ключ доступа для учётной записи из приглашения. Приглашение используется только после успешной проверки.",
    loginButton: "Войти с ключом доступа", inviteButton: "Создать ключ доступа", label: "Название ключа", labelHint: "Например, рабочий ноутбук или аппаратный ключ.",
    cancel: "Отменить", options: "Подготовка запроса…", authenticator: "Подтвердите действие в окне устройства…", verify: "Проверяем ключ на сервере…", success: "Доступ открыт. Переходим на платформу…",
    unsupported: "Для ключа доступа нужен поддерживаемый браузер и защищённый адрес HTTPS (или localhost).", unavailable: "Вход пока недоступен: внутреннее хранилище доступа не настроено. Обратитесь к администратору.",
    noInvite: "В этой ссылке нет приглашения. Откройте полную одноразовую ссылку, полученную от администратора.",
    existing: "У меня уже есть ключ доступа", footnote: "Доступ только по приглашению. Пароли не используются.", session: "Сессия действует 30 минут без автоматического продления. Для завершения работы используйте «Выйти».",
  },
  kz: {
    private: "Ішкі платформа", login: "Қол жеткізу кілтімен кіру", invite: "Шақыруды қабылдау",
    intro: "Өз құрылғыңызда кіруді растаңыз немесе аппараттық кілтті пайдаланыңыз.",
    inviteIntro: "Шақырудағы есептік жазба үшін жеке қол жеткізу кілтін жасаңыз. Шақыру тек сәтті тексеруден кейін пайдаланылады.",
    loginButton: "Кілтпен кіру", inviteButton: "Қол жеткізу кілтін жасау", label: "Кілт атауы", labelHint: "Мысалы, жұмыс ноутбугі немесе аппараттық кілт.",
    cancel: "Болдырмау", options: "Сұрау дайындалуда…", authenticator: "Құрылғы терезесінде әрекетті растаңыз…", verify: "Кілт серверде тексерілуде…", success: "Қол жеткізу ашылды. Платформаға өту…",
    unsupported: "Кілт үшін қолдайтын браузер және қорғалған HTTPS мекенжайы (немесе localhost) қажет.", unavailable: "Кіру қолжетімсіз: ішкі қол жеткізу қоймасы бапталмаған. Әкімшіге хабарласыңыз.",
    noInvite: "Бұл сілтемеде шақыру жоқ. Әкімшіден алынған толық бір реттік сілтемені ашыңыз.",
    existing: "Менде қол жеткізу кілті бар", footnote: "Тек шақырумен кіруге болады. Құпиясөздер қолданылмайды.", session: "Сессия автоматты ұзартусыз 30 минутқа жарамды. Жұмысты аяқтау үшін «Шығу» пәрменін пайдаланыңыз.",
  },
};

export function PasskeyGate({ mode, configured, next = "/", lang: initialLang = "ru" }: { mode: "login" | "invite"; configured: boolean; next?: string; lang?: "ru" | "kz" }) {
  const [lang, setLang] = useState(initialLang);
  const t = copy[lang];
  const [phase, setPhase] = useState<Phase>("idle");
  const [supported, setSupported] = useState<boolean | null>(null);
  const [token, setToken] = useState<string | null>(null);
  const [captured, setCaptured] = useState(mode === "login");
  const [error, setError] = useState("");
  const [label, setLabel] = useState("");
  const tokenCaptured = useRef(false);
  const active = useRef<AbortController | null>(null);
  const shackle = useRef<SVGSVGElement>(null);
  const errorElement = useRef<HTMLParagraphElement>(null);
  const busy = phase !== "idle";

  useEffect(() => {
    setSupported(window.isSecureContext && browserSupportsWebAuthn());
    if (mode === "invite" && !tokenCaptured.current) {
      tokenCaptured.current = true;
      const invitation = new URLSearchParams(window.location.hash.slice(1)).get("token");
      // Keep the raw one-use secret only in this page's memory, never in a query or browser storage.
      window.history.replaceState(window.history.state, "", `${window.location.pathname}${window.location.search}`);
      setToken(invitation || null);
      setCaptured(true);
    }
    return () => { active.current?.abort(); WebAuthnAbortService.cancelCeremony(); };
  }, [mode]);
  useEffect(() => { if (error) errorElement.current?.focus(); }, [error]);

  function changeLanguage(value: "ru" | "kz") {
    setLang(value);
    const url = new URL(window.location.href);
    url.searchParams.set("lang", value);
    window.history.replaceState(window.history.state, "", `${url.pathname}${url.search}`);
  }

  async function submit(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    if (active.current || !configured || !supported || mode === "invite" && !token) return;
    const controller = new AbortController();
    active.current = controller;
    setError("");
    setPhase("options");
    try {
      let result: { ok: true };
      if (mode === "login") {
        const ceremony = await accessRequest<{ challengeId: string; options: PublicKeyCredentialRequestOptionsJSON }>("/api/auth/authentication/options", {}, controller.signal);
        if (controller.signal.aborted) throw new DOMException("Cancelled", "AbortError");
        setPhase("authenticator");
        const response = await startAuthentication({ optionsJSON: ceremony.options });
        if (controller.signal.aborted) throw new DOMException("Cancelled", "AbortError");
        setPhase("verify");
        result = await accessRequest<{ ok: true }>("/api/auth/authentication/verify", { challengeId: ceremony.challengeId, response });
      } else {
        const ceremony = await accessRequest<{ challengeId: string; options: PublicKeyCredentialCreationOptionsJSON }>("/api/auth/registration/options", { token }, controller.signal);
        if (controller.signal.aborted) throw new DOMException("Cancelled", "AbortError");
        setPhase("authenticator");
        const response = await startRegistration({ optionsJSON: ceremony.options });
        if (controller.signal.aborted) throw new DOMException("Cancelled", "AbortError");
        setPhase("verify");
        result = await accessRequest<{ ok: true }>("/api/auth/registration/verify", { challengeId: ceremony.challengeId, response, label: label.trim() });
      }
      if (result.ok !== true) throw new Error("Unverified response");
      setPhase("success");
      // The lock moves only after the server has verified the ceremony and issued the session.
      if (shackle.current && typeof shackle.current.animate === "function" && !window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
        await shackle.current.animate([
          { transform: "translateY(0) rotate(0deg)" },
          { transform: "translateY(-12px) rotate(-26deg)" },
        ], { duration: 420, easing: "cubic-bezier(.2,.7,.2,1)", fill: "forwards" }).finished.catch(() => {});
      }
      try { localStorage.removeItem("saq-comparison"); } catch { /* No private selection crosses a new login. */ }
      try { sessionStorage.removeItem("saq-material-entry"); } catch { /* Browser storage may be disabled. */ }
      window.location.assign(mode === "invite" ? "/account/passkeys" : safeAccessDestination(next));
    } catch (failure) {
      setError(accessErrorMessage(failure));
      setPhase("idle");
    } finally { active.current = null; }
  }

  const status = phase === "idle" ? "" : t[phase];
  const warning = !configured ? t.unavailable : supported === false ? t.unsupported : mode === "invite" && captured && !token ? t.noInvite : "";
  return <main id="main" className={styles.gate} lang={lang === "kz" ? "kk" : "ru"}>
    <div className={styles.gateBrand}><span>saq qurylys</span><span>{t.private}</span></div>
    <div className={styles.gateGrid}>
      <div className={styles.lock} data-unlocked={phase === "success" || undefined} aria-hidden="true">
        <svg ref={shackle} className={styles.shackle} viewBox="0 0 180 140" fill="none"><path d="M34 131V65a56 56 0 0 1 112 0v66" stroke="currentColor" strokeWidth="13" strokeLinecap="round" /></svg>
        <img className={styles.crest} src="/identity/saq-qurylys-crest.svg" alt="" width={300} height={360} fetchPriority="high" />
      </div>
      <div className={styles.divider} aria-hidden="true" />
      <section className={styles.gatePanel} aria-labelledby="access-title">
        <h1 id="access-title">{mode === "invite" ? t.invite : t.login}</h1>
        <p className={styles.intro}>{mode === "invite" ? t.inviteIntro : t.intro}</p>
        {warning && <p className={styles.error} role="alert">{warning}</p>}
        <form onSubmit={submit} aria-busy={busy} className={styles.form}>
          {mode === "invite" && <label>{t.label}<input name="label" value={label} onChange={event => setLabel(event.target.value)} maxLength={100} required disabled={busy} autoComplete="off" aria-describedby="key-label-hint" /><span id="key-label-hint" className={styles.hint}>{t.labelHint}</span></label>}
          <button className={styles.passkeyButton} disabled={busy || !configured || supported !== true || mode === "invite" && !token} type="submit">
            <svg viewBox="0 0 24 24" width="21" height="21" fill="none" aria-hidden="true"><circle cx="8" cy="9" r="4" stroke="currentColor" strokeWidth="1.7" /><path d="m11 12 8 8m-3-3 3-3m-6 0 3-3" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" /></svg>
            {mode === "invite" ? t.inviteButton : t.loginButton}
          </button>
          {(phase === "options" || phase === "authenticator") && <button type="button" className={styles.cancelButton} onClick={() => { active.current?.abort(); WebAuthnAbortService.cancelCeremony(); }}>{t.cancel}</button>}
          <p className={styles.status} role="status" aria-live="polite">{status}</p>
          {error && <p ref={errorElement} className={styles.error} role="alert" tabIndex={-1}>{error}</p>}
        </form>
        <p className={styles.hint}>{t.footnote}</p>
        <p className={styles.hint}>{t.session}</p>
        {mode === "invite" && <a className={styles.existing} href={`/login?lang=${lang}`}>{t.existing}</a>}
      </section>
    </div>
    <nav className={styles.gateLanguages} aria-label="Тіл / Язык"><button type="button" lang="kk" aria-current={lang === "kz"} disabled={busy} onClick={() => changeLanguage("kz")}>Қаз</button><button type="button" lang="ru" aria-current={lang === "ru"} disabled={busy} onClick={() => changeLanguage("ru")}>Рус</button></nav>
    <noscript><p className={styles.error}>Для входа с ключом доступа включите JavaScript в браузере.</p></noscript>
  </main>;
}
