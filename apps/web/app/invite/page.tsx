import { PasskeyGate } from "../../components/private-access/passkey-gate";
import { authConfigured } from "../../lib/auth";
import { language, type SearchValues } from "../../lib/i18n";

export default async function InvitePage({ searchParams }: { searchParams: Promise<SearchValues> }) {
  const query = await searchParams;
  return <PasskeyGate mode="invite" configured={authConfigured()} lang={language(query.lang)} />;
}
