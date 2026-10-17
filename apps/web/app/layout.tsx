import type { Metadata } from "next";
import { headers } from "next/headers";
import { PrivateShell } from "../components/private-access/private-shell";
import { requireStaff } from "../lib/auth";
import { isAdminHost } from "../lib/host-policy";
import "maplibre-gl/dist/maplibre-gl.css";
import "./globals.css";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
export const metadata: Metadata = {
  title: "SAQ QURYLYS — внутренняя платформа",
  robots: { index: false, follow: false, nocache: true, googleBot: { index: false, follow: false, noimageindex: true } },
  referrer: "same-origin",
  icons: { icon: "/identity/favicon.ico" },
};

export default async function RootLayout({ children }: { children: React.ReactNode }) {
  const requestHeaders = await headers();
  const authShell = requestHeaders.get("x-saq-auth-shell") === "1";
  const staff = authShell ? null : await requireStaff();
  return <html lang="ru"><head><link rel="stylesheet" href="/fonts/fonts.css" /><link rel="preload" href="/fonts/font-02.woff2" as="font" type="font/woff2" crossOrigin="anonymous" /></head><body>
    {staff ? <PrivateShell identity={staff} adminHost={isAdminHost(requestHeaders)} demo={process.env.DEMO_MODE === "true"}>{children}</PrivateShell> : children}
  </body></html>;
}
