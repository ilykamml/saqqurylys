import { authenticationVerify, authFailure } from "../../../../../lib/auth";

export const runtime = "nodejs";
export async function POST(request: Request) {
  try { return await authenticationVerify(request); }
  catch (error) { return authFailure(error); }
}
