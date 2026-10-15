import Link from "next/link";
import { redirect } from "next/navigation";
import { Field } from "@saq/ui";
import { authConfigured, currentStaff } from "../../lib/auth";
import { webOrigins } from "../../lib/host-policy";
import { dictionary, href, language, one, type SearchValues } from "../../lib/i18n";

export default async function LoginPage({ searchParams }: { searchParams: Promise<SearchValues> }) {
  const query = await searchParams; const lang = language(query.lang); const t = dictionary(lang);
  if (await currentStaff()) redirect(new URL(href("/admin", lang), webOrigins().admin).href);
  const configured = authConfigured();
  return <main id="main" className="login-page" lang={lang === "kz" ? "kk" : "ru"}><div className="login-identity" aria-hidden="true"><img src="/identity/saq-qurylys-crest.svg" alt="" width={300} height={360} /></div><div className="login-panel"><h1>{lang === "kz" ? "Кіру" : "Вход"}</h1>{one(query.error) && <p className="notice error" role="alert">{t.loginFailed}</p>}{configured ? <form action="/api/auth/login" method="post" className="admin-form"><input type="hidden" name="lang" value={lang} /><Field label={t.email}><input type="email" name="email" required autoComplete="username" maxLength={200} /></Field><Field label={t.password}><input type="password" name="password" required autoComplete="current-password" minLength={12} maxLength={1024} /></Field><button>{t.login}</button></form> : <p className="notice">{t.authNotConfigured}</p>}<p><Link href={href("/", lang, { view: "catalogue" })}>← {t.catalogue}</Link></p></div></main>;
}
