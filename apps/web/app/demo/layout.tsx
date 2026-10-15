import { requireStaff } from "../../lib/auth";

export default async function DemoLayout({ children }: { children: React.ReactNode }) {
  await requireStaff();
  return children;
}
