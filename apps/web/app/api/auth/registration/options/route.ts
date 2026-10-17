import { registrationOptions, authFailure } from "../../../../../lib/auth";

export const runtime = "nodejs";
export async function POST(request: Request) {
  try { return await registrationOptions(request); }
  catch (error) { return authFailure(error); }
}
