import { APICallError } from "ai";

const quotaCodes: Readonly<Record<string, true>> = { usage_limit_reached: true, insufficient_quota: true, quota_exceeded: true };

/** The proxy has already tried eligible credentials; do not hide its refusal behind local retry limits. */
export async function stopExhaustedProviderRetries(response: Response, url: string): Promise<Response> {
  if (response.status !== 429 && response.status !== 503) return response;
  const body = await response.clone().json().catch(() => null) as {
    error?: { code?: unknown; type?: unknown; message?: unknown };
  } | null;
  const error = body?.error;
  const code = typeof error?.code === "string" ? error.code : "";
  const type = typeof error?.type === "string" ? error.type : "";
  const message = typeof error?.message === "string" ? error.message : "";
  const quota = quotaCodes[code] === true || quotaCodes[type] === true
    || (["auth_unavailable", "model_cooldown"].includes(code) && /\b(?:usage_limit_reached|insufficient_quota|quota_exceeded)\b/u.test(message));
  const cooling = code === "model_cooldown";
  if (!quota && !cooling) return response;
  await response.body?.cancel();
  throw new APICallError({
    message: quota ? "ANALYSIS_PROVIDER_QUOTA: configured model credentials exhausted their provider quota" : "ANALYSIS_PROVIDER_UNAVAILABLE: configured model credentials are cooling down",
    url, requestBodyValues: undefined, statusCode: response.status, isRetryable: false,
  });
}
