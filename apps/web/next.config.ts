import type { NextConfig } from "next";

const config: NextConfig = {
  poweredByHeader: false,
  reactStrictMode: true,
  // Let the host boundary return 404 even for restricted paths with a trailing slash.
  skipTrailingSlashRedirect: true,
  // Keep /_next/data and other resource paths visible to the closed perimeter.
  skipProxyUrlNormalize: true,
  serverExternalPackages: ["pg", "bullmq", "ioredis", "pdfjs-dist", "playwright", "playwright-core", "qrcode"],
  webpack(webpackConfig) {
    // Shared Node packages use ESM .js specifiers for their TypeScript sources.
    webpackConfig.resolve.extensionAlias = {
      ...webpackConfig.resolve.extensionAlias,
      ".js": [".ts", ".tsx", ".js"],
    };
    return webpackConfig;
  },
  async headers() {
    return [{ source: "/:path*", headers: [
      { key: "X-Content-Type-Options", value: "nosniff" },
      { key: "Referrer-Policy", value: "same-origin" },
      { key: "X-Frame-Options", value: "DENY" },
      { key: "Permissions-Policy", value: "camera=(), microphone=(), geolocation=()" },
      { key: "X-Robots-Tag", value: "noindex, nofollow, noarchive" },
      { key: "Cache-Control", value: "private, no-store" },
    ] }];
  },
};
export default config;
