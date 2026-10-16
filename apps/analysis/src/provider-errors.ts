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

/** Reservations are conservative holds, not confirmed provider consumption. */
export function assertProviderRequestReady(state: { reservedInput: number; reservedOutput: number; reservedCost: number }, expiresAt: number): void {
  if (Date.now() >= expiresAt) throw new Error("ANALYSIS_LIMIT: duration exhausted before model invocation");
  if (state.reservedInput > 0 || state.reservedOutput > 0 || state.reservedCost > 0) {
    throw new Error("ANALYSIS_LIMIT: previous model invocation has unconfirmed provider usage; its reservation remains held");
  }
}

/** An unreconciled reservation is not permission to retry an invocation with unknown usage. */
export async function fetchReservedProviderRequest(input: Parameters<typeof fetch>[0], init: RequestInit, expiresAt: number): Promise<Response> {
  const url = input instanceof Request ? input.url : String(input);
  const remainingMs = expiresAt - Date.now();
  if (remainingMs <= 0) throw new APICallError({
    message: "ANALYSIS_LIMIT: duration exhausted before model invocation",
    url, requestBodyValues: undefined, isRetryable: false,
  });
  const deadlineSignal = AbortSignal.timeout(remainingMs);
  const signal = init.signal ? AbortSignal.any([init.signal, deadlineSignal]) : deadlineSignal;
  try {
    const response = await stopExhaustedProviderRetries(await fetch(input, { ...init, signal, redirect: "error" }), url);
    if (response.ok) return response;
    const responseBody = await response.text();
    let message = `Model provider HTTP ${response.status}`;
    try {
      const body = JSON.parse(responseBody) as { error?: { message?: unknown } };
      if (typeof body.error?.message === "string") message += `: ${body.error.message}`;
    } catch { /* Preserve non-JSON refusals in responseBody without replacing their HTTP status. */ }
    throw new APICallError({
      message, url, requestBodyValues: undefined, statusCode: response.status,
      responseHeaders: Object.fromEntries(response.headers), responseBody, isRetryable: false,
    });
  } catch (error) {
    if (APICallError.isInstance(error) && !error.isRetryable) throw error;
    // The SDK retries network errors found in an Error.cause chain even when isRetryable=false.
    // Retain the original failure in data so it cannot silently restart this reservation.
    throw new APICallError({
      message: deadlineSignal.aborted ? "ANALYSIS_LIMIT: duration exhausted during model invocation"
        : signal.aborted ? "ANALYSIS_LIMIT: model invocation cancelled"
        : error instanceof Error ? error.message : "Model provider request failed before usage was confirmed",
      url, requestBodyValues: undefined, data: error, isRetryable: false,
    });
  }
}
