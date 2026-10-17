import { PasskeysPanel } from "../../../components/private-access/passkeys-panel";
import { requireStaff } from "../../../lib/auth";

export default async function AccountPasskeysPage() {
  const identity = await requireStaff();
  return <PasskeysPanel identity={identity} />;
}
