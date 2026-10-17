import { handleFormAction } from "../../../../lib/form-actions";

export async function POST(request: Request, context: { params: Promise<{ action: string }> }) {
  const { action } = await context.params;
  return handleFormAction(request, action, "admin");
}
