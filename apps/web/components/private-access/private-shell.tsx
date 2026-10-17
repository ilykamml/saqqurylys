"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { Suspense, useEffect, useRef, type ReactNode } from "react";
import { Navigation } from "../navigation";
import { ComparisonProvider } from "../comparison-selection";
import { DemoNotice, Footer } from "../chrome";
import { MotionRegion } from "../motion";
import { safeAccessDestination } from "../../lib/private-perimeter";
import type { AccessIdentity } from "./access-client";
import styles from "./access.module.css";

export function PrivateShell({ children, identity, adminHost, demo }: { children: ReactNode; identity: AccessIdentity; adminHost: boolean; demo: boolean }) {
  const pathname = usePathname();
  const authPage = pathname === "/login" || pathname === "/invite";
  const shell = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (authPage) return;
    function clearPrivateStorage() {
      try { localStorage.removeItem("saq-comparison"); } catch { /* Browser storage can be disabled. */ }
      try { sessionStorage.removeItem("saq-material-entry"); } catch { /* Do not clear another application's storage. */ }
    }
    function onSubmit(event: SubmitEvent) {
      if (!(event.target instanceof HTMLFormElement)) return;
      const action = new URL(event.target.action, window.location.href);
      if (action.origin === window.location.origin && action.pathname === "/api/auth/logout") clearPrivateStorage();
    }
    function onHide(event: PageTransitionEvent) {
      // Hide the frozen snapshot; never log out on unload or ordinary navigation.
      if (event.persisted && shell.current) shell.current.hidden = true;
    }
    async function onShow(event: PageTransitionEvent) {
      if (!event.persisted) return;
      if (shell.current) shell.current.hidden = true;
      try {
        const response = await fetch("/api/auth/session", { credentials: "same-origin", cache: "no-store", headers: { Accept: "application/json" } });
        if (!response.ok) throw new Error("Session unavailable");
        const session = await response.json() as { identity: AccessIdentity };
        if (session.identity.id !== identity.id) throw new Error("Identity changed");
        if (session.identity.csrf !== identity.csrf || session.identity.role !== identity.role) {
          window.location.reload();
          return;
        }
        if (shell.current) shell.current.hidden = false;
      } catch {
        clearPrivateStorage();
        const next = safeAccessDestination(`${window.location.pathname}${window.location.search}${window.location.hash}`);
        window.location.replace(`/login?next=${encodeURIComponent(next)}`);
      }
    }
    document.addEventListener("submit", onSubmit, true);
    window.addEventListener("pagehide", onHide);
    window.addEventListener("pageshow", onShow);
    return () => {
      document.removeEventListener("submit", onSubmit, true);
      window.removeEventListener("pagehide", onHide);
      window.removeEventListener("pageshow", onShow);
    };
  }, [authPage, identity.id, identity.csrf, identity.role]);

  // Root layouts survive client navigation. A redirected login must not retain private chrome or storage readers.
  if (authPage) return children;
  return <div ref={shell} className={styles.privateShell}><ComparisonProvider>
    <a className="skip-link" href="#main">К содержимому — Мазмұнға өту</a>
    <header className="site-header"><div className="shell header-inner"><Suspense fallback={<a className="brand" href="/">saq qurylys</a>}><Navigation adminHost={adminHost} staff={{ name: identity.name, csrf: identity.csrf }} /></Suspense></div>
      <nav className={`shell ${styles.accessLinks}`} aria-label="Управление доступом"><Link href="/account/passkeys">Мои ключи доступа</Link>{adminHost && identity.role === "admin" && <Link href="/admin/access">Пользователи и приглашения</Link>}</nav>
    </header>
    <div className="shell content-shell"><Suspense fallback={null}><DemoNotice demo={demo} /></Suspense><MotionRegion>{children}</MotionRegion></div>
    <Suspense fallback={null}><Footer adminHost={adminHost} /></Suspense>
  </ComparisonProvider></div>;
}
