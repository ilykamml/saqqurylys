import { NextResponse, type NextRequest } from "next/server";
import { isAdminHost, isAdminPath, webOrigins } from "./lib/host-policy";

export function proxy(request: NextRequest) {
  const origins = webOrigins();
  const adminHost = isAdminHost(request.headers, origins);
  if (!adminHost && isAdminPath(request.nextUrl.pathname)) {
    return new NextResponse("Not found", { status: 404, headers: { "Cache-Control": "no-store" } });
  }
  // The same app still serves catalogue previews on the admin host.
  if (adminHost && request.nextUrl.pathname === "/" && !request.nextUrl.searchParams.has("view")) {
    const target = new URL("/admin", origins.admin);
    target.search = request.nextUrl.search;
    return NextResponse.redirect(target, 307);
  }
  return NextResponse.next();
}

export const config = {
  matcher: ["/", "/login/:path*", "/admin/:path*", "/api/auth/:path*", "/api/admin/:path*", "/demo/:path*", "/api/demo/:path*"],
};
