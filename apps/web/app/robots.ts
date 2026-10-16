import type { MetadataRoute } from "next";
import { headers } from "next/headers";
import { isAdminHost, webOrigins } from "../lib/host-policy";

export const dynamic = "force-dynamic";

export default async function robots(): Promise<MetadataRoute.Robots> {
  if (isAdminHost(await headers())) return { rules: { userAgent: "*", disallow: "/" } };
  return {
    rules: { userAgent: "*", allow: "/", disallow: ["/login", "/admin", "/api", "/demo"] },
    sitemap: new URL("/sitemap.xml", webOrigins().public).href,
  };
}
