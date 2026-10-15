import type { Metadata } from "next";
import { headers } from "next/headers";
import { Suspense } from "react";
import { Navigation } from "../components/navigation";
import { DemoNotice, Footer } from "../components/chrome";
import { ComparisonProvider } from "../components/comparison-selection";
import { MotionRegion } from "../components/motion";
import { currentStaff } from "../lib/auth";
import { isAdminHost } from "../lib/host-policy";
import "maplibre-gl/dist/maplibre-gl.css";
import "./globals.css";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
export const metadata: Metadata = { title: { default: "SAQ QURYLYS — сведения о строительстве", template: "%s — SAQ QURYLYS" }, description: "Документы, история и готовые доказательные отчеты о жилищном строительстве Казахстана.", icons: { icon: "/identity/favicon.ico" } };

export default async function RootLayout({ children }: { children: React.ReactNode }) {
  const adminHost = isAdminHost(await headers());
  const staff = await currentStaff();
  return <html lang="ru"><head><link rel="stylesheet" href="/fonts/fonts.css" /><link rel="preload" href="/fonts/font-02.woff2" as="font" type="font/woff2" crossOrigin="anonymous" /></head><body><ComparisonProvider><a className="skip-link" href="#main">К содержимому — Мазмұнға өту</a><header className="site-header"><div className="shell header-inner"><Suspense fallback={<a className="brand" href="/">saq qurylys</a>}><Navigation adminHost={adminHost} staff={staff ? { name: staff.name, csrf: staff.csrf } : null} /></Suspense></div></header><div className="shell content-shell"><Suspense fallback={null}><DemoNotice demo={process.env.DEMO_MODE === "true"} /></Suspense><MotionRegion>{children}</MotionRegion></div><Suspense fallback={null}><Footer adminHost={adminHost} /></Suspense></ComparisonProvider></body></html>;
}
