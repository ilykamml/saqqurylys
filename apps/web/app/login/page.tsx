import { redirect } from "next/navigation";
import { Field, Panel } from "@saq/ui";
import { authConfigured, currentStaff } from "../../lib/auth";
import { dictionary, href, language, one, type SearchValues } from "../../lib/i18n";

export default async function LoginPage({ searchParams }: { searchParams: Promise<SearchValues> }) {
  const query = await searchParams; const lang = language(query.lang); const t = dictionary(lang);
  if (await currentStaff()) redirect(href("/admin", lang));
  const configured = authConfigured();
  return <main id="main" lang={lang === "kz" ? "kk" : "ru"}><div className="login-panel"><Panel title={t.loginTitle}><p>{t.loginHelp}</p>{one(query.error) && <p className="notice error" role="alert">{t.loginFailed}</p>}{configured ? <form action="/api/auth/login" method="post" className="admin-form"><input type="hidden" name="lang" value={lang} /><Field label={t.email}><input type="email" name="email" required autoComplete="username" maxLength={200} /></Field><Field label={t.password}><input type="password" name="password" required autoComplete="current-password" minLength={12} maxLength={1024} /></Field><button>{t.login}</button></form> : <p className="notice">{t.authNotConfigured}</p>}<p><a href={href("/", lang)}>{t.back}</a></p></Panel></div></main>;
}
