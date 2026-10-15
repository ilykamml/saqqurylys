import { NextResponse } from "next/server";
import { assertCsrf, assertSameOrigin, currentStaff, requestOrigin, session } from "../../../../lib/auth";
import { readForm } from "../../../../lib/http";

export async function POST(request: Request) {
  try {
    assertSameOrigin(request);
    const identity = await currentStaff();
    if (!identity) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
    const form = await readForm(request, 4096);
    assertCsrf(form.get("csrf"), identity);
    (await session()).destroy();
    return NextResponse.redirect(new URL("/", requestOrigin(request)), 303);
  } catch { return NextResponse.json({ error: "forbidden" }, { status: 403 }); }
}
