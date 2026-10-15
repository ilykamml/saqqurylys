import { Suspense } from "react";
import { AdminNavigation } from "../../components/admin-navigation";
import { requireStaff } from "../../lib/auth";

export default async function AdminLayout({ children }: { children: React.ReactNode }) {
  const staff = await requireStaff();
  return <><Suspense fallback={null}><AdminNavigation role={staff.role} /></Suspense>{children}</>;
}
