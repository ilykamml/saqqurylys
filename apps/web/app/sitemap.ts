import type { MetadataRoute } from "next";
import { headers } from "next/headers";
import { getConfig } from "@saq/config";
import { DEMO_ASSET_SETS } from "../../../packages/domain/src/demo-assets";
import { isAdminHost, webOrigins } from "../lib/host-policy";

export const dynamic = "force-dynamic";

export default async function sitemap(): Promise<MetadataRoute.Sitemap> {
  if (isAdminHost(await headers())) return [];
  const origin = webOrigins().public;
  const entries: MetadataRoute.Sitemap = [{ url: origin.href }];
  if (getConfig().demoMode) {
    for (const set of DEMO_ASSET_SETS) entries.push({ url: new URL(`/projects/${encodeURIComponent(set.projectId)}`, origin).href });
  }
  return entries;
}
