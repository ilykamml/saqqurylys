import { AccessPanel } from "../../../components/private-access/access-panel";
import { requireStaff } from "../../../lib/auth";

export default async function AdminAccessPage() {
  const identity = await requireStaff("admin");
  return <AccessPanel identity={identity} />;
}
