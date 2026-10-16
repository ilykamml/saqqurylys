import { validatePublicUrl } from "./http.js";
import type { Provenance } from "./types.js";

export interface SocialProfile {
  platform: "instagram" | "facebook" | "telegram" | "youtube" | "tiktok";
  url: string;
  status: "linked_candidate";
  provenance: Provenance;
}

/** Only explicit public profile links. A publisher's outbound link is not proof of account ownership. */
export function extractSocialProfiles(links: { url: string; text: string; locator: string }[], sourceUrl: string): SocialProfile[] {
  const profiles = new Map<string, SocialProfile>();
  for (const link of links.slice(0, 1_000)) {
    try {
      const original = validatePublicUrl(new URL(link.url, sourceUrl).toString());
      const host = original.hostname.toLowerCase().replace(/^www\./, "");
      const path = original.pathname.replace(/\/$/, "");
      let platform: SocialProfile["platform"];
      let profilePath = path;
      let search = "";
      if (host === "instagram.com" && /^\/[A-Za-z0-9_.]{1,30}$/.test(path) && !/^\/(?:p|reel|reels|stories|explore|accounts|direct|about|share|legal)$/i.test(path)) platform = "instagram";
      else if (host === "facebook.com" && path === "/profile.php" && /^\d{1,30}$/.test(original.searchParams.get("id") ?? "")) {
        platform = "facebook"; search = `?id=${original.searchParams.get("id")}`;
      } else if (host === "facebook.com" && /^\/[A-Za-z0-9.\-]{1,100}$/.test(path) && !/^\/(?:sharer|sharer.php|share.php|dialog|plugins|login|checkpoint|groups|events|watch|ads|marketplace|gaming|reel|reels|photo.php|permalink.php|story.php|help|privacy|policies)$/i.test(path)) platform = "facebook";
      else if (host === "t.me" && /^\/(?:s\/)?[A-Za-z0-9_]{5,32}$/.test(path) && !/^\/(?:s\/)?(?:share|joinchat|proxy|socks|login|iv|addstickers|addemoji|boost)$/i.test(path)) {
        platform = "telegram"; profilePath = path.replace(/^\/s\//, "/");
      } else if (host === "youtube.com" && /^\/(?:@[A-Za-z0-9_.\-]{1,100}|(?:channel|c|user)\/[A-Za-z0-9_\-]{1,100})$/.test(path)) platform = "youtube";
      else if (host === "tiktok.com" && /^\/@[A-Za-z0-9_.]{1,32}$/.test(path)) platform = "tiktok";
      else continue;
      const url = `https://${host}${profilePath}${search}`;
      if (!profiles.has(url)) profiles.set(url, { platform, url, status: "linked_candidate",
        provenance: { sourceUrl, locator: link.locator, quote: link.text || link.url } });
      if (profiles.size === 32) break;
    } catch { /* Private invitations, malformed URLs and unapproved schemes never become public profiles. */ }
  }
  return [...profiles.values()];
}
