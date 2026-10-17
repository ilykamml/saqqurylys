import { authenticationOptions, authFailure } from "../../../../../lib/auth";

export const runtime = "nodejs";
export async function POST(request: Request) {
  try { return await authenticationOptions(request); }
  catch (error) { return authFailure(error); }
}
