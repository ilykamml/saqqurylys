import { redirect } from "next/navigation";
import { authConfigured, currentStaff } from "../../lib/auth";
import { webOrigins } from "../../lib/host-policy";
import { language, one, type SearchValues } from "../../lib/i18n";
import { safeAccessDestination } from "../../lib/private-perimeter";
import { PasskeyGate } from "../../components/private-access/passkey-gate";

export default async function LoginPage({ searchParams }: { searchParams: Promise<SearchValues> }) {
  const query = await searchParams;
  const lang = language(query.lang);
  const next = safeAccessDestination(one(query.next));
  if (await currentStaff()) redirect(new URL(next, webOrigins().admin).href);
  return <PasskeyGate mode="login" configured={authConfigured()} next={next} lang={lang} />;
}
