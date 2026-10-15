import { NextResponse } from "next/server";
import { allowLogin, assertSameOrigin, authenticate, authConfigured, establishSession, requestOrigin } from "../../../../lib/auth";
import { readForm } from "../../../../lib/http";

export async function POST(request: Request) {
  try { assertSameOrigin(request); } catch { return NextResponse.json({ error: "forbidden" }, { status: 403 }); }
  if (!authConfigured()) return NextResponse.json({ error: "Staff authentication is not configured" }, { status: 503 });
  let form: FormData;
  try { form = await readForm(request, 4096); } catch { return NextResponse.json({ error: "Invalid login form" }, { status: 400 }); }
  const email = String(form.get("email") ?? "").slice(0, 200);
  const password = String(form.get("password") ?? "");
  const lang = form.get("lang") === "kz" ? "kz" : "ru";
  if (password.length > 1024 || !allowLogin(email.trim().toLowerCase())) return NextResponse.redirect(new URL(`/login?lang=${lang}&error=credentials`, requestOrigin(request)), 303);
  const user = await authenticate(email, password);
  if (!user) return NextResponse.redirect(new URL(`/login?lang=${lang}&error=credentials`, requestOrigin(request)), 303);
  await establishSession(user);
  return NextResponse.redirect(new URL(`/admin?lang=${lang}`, requestOrigin(request)), 303);
}
