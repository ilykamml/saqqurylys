import type { Metadata } from "next";
import { Suspense } from "react";
import { Navigation } from "../components/navigation";
import { DemoNotice, Footer } from "../components/chrome";
import { currentStaff } from "../lib/auth";
import "maplibre-gl/dist/maplibre-gl.css";
import "./globals.css";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
export const metadata: Metadata = { title: { default: "SAQ QURYLYS — сведения о строительстве", template: "%s — SAQ QURYLYS" }, description: "Документы, история и готовые доказательные отчеты о жилищном строительстве Казахстана." };

export default async function RootLayout({ children }: { children: React.ReactNode }) {
  const staff = await currentStaff();
  return <html lang="ru"><body><a className="skip-link" href="#main">К содержимому — Мазмұнға өту</a><header className="site-header"><div className="shell header-inner"><Suspense fallback={<a className="brand" href="/">SAQ QURYLYS</a>}><Navigation staff={staff ? { name: staff.name, csrf: staff.csrf } : null} /></Suspense></div></header><div className="shell"><Suspense fallback={null}><DemoNotice demo={process.env.DEMO_MODE === "true"} /></Suspense>{children}</div><Suspense fallback={null}><Footer /></Suspense></body></html>;
}
