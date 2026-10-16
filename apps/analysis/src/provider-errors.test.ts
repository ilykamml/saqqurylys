import assert from "node:assert/strict";
import test from "node:test";
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import { APICallError, generateText, streamText } from "ai";
import { assertProviderRequestReady, fetchReservedProviderRequest, stopExhaustedProviderRetries } from "./provider-errors.js";

const url = "http://127.0.0.1:8317/v1";
const refusal = (status: number, error: Record<string, unknown>) => new Response(JSON.stringify({ error }), { status });

test("exhausted provider quota stops SDK retries without retaining provider response details", async () => {
  for (const code of ["usage_limit_reached", "insufficient_quota", "quota_exceeded"]) {
    await assert.rejects(stopExhaustedProviderRetries(refusal(429, { code, message: "private provider detail" }), url), error => {
      assert.ok(APICallError.isInstance(error));
      assert.equal(error.isRetryable, false);
      assert.match(error.message, /^ANALYSIS_PROVIDER_QUOTA:/u);
      assert.equal(error.responseBody, undefined);
      assert.equal(error.requestBodyValues, undefined);
      assert.equal(error.message.includes("private provider detail"), false);
      return true;
    });
  }
});

test("proxy quota cause outranks credential unavailability while ordinary cooling stays distinct", async () => {
  await assert.rejects(stopExhaustedProviderRetries(refusal(503, { code: "auth_unavailable", message: "no auth available (last upstream error: usage_limit_reached)" }), url), /ANALYSIS_PROVIDER_QUOTA:/u);
  await assert.rejects(stopExhaustedProviderRetries(refusal(429, { code: "model_cooldown", message: "All credentials are cooling down" }), url), /ANALYSIS_PROVIDER_UNAVAILABLE:/u);
});

test("malformed requests and unrelated provider errors do not enter the quota boundary", async () => {
  for (const response of [
    refusal(400, { code: "usage_limit_reached" }),
    refusal(422, { code: "invalid_request_error", message: "quota_exceeded is not a valid parameter" }),
    refusal(429, { code: "rate_limit_exceeded" }),
    refusal(503, { code: "auth_unavailable", message: "no auth available" }),
    new Response("not JSON", { status: 503 }),
    new Response("accepted", { status: 200 }),
  ]) {
    assert.equal(await stopExhaustedProviderRetries(response, url), response);
    assert.equal(response.bodyUsed, false);
  }
});

test("a reserved invocation keeps its original HTTP refusal instead of retrying into a false output limit", async (t) => {
  let attempts = 0;
  t.mock.method(globalThis, "fetch", async () => {
    attempts++;
    return refusal(503, { code: "upstream_failed", message: "Original upstream failure" });
  });
  const provider = createOpenAICompatible({
    name: "saq-codex-proxy", baseURL: url, apiKey: "test",
    fetch: (input, init) => fetchReservedProviderRequest(input, init ?? {}, Date.now() + 1_000),
  });
  await assert.rejects(generateText({ model: provider("gpt-6-luna"), prompt: "Saved material", maxRetries: 2 }), error => {
    assert.ok(APICallError.isInstance(error));
    assert.equal(error.isRetryable, false);
    assert.equal(error.statusCode, 503);
    assert.match(error.message, /Original upstream failure/u);
    assert.equal(JSON.parse(error.responseBody!).error.code, "upstream_failed");
    assert.equal(error.requestBodyValues, undefined);
    assert.equal(/output token|model call limit/u.test(error.message), false);
    return true;
  });
  assert.equal(attempts, 1);
});

test("the reserved model deadline remains a non-retryable duration stop when the SDK has no matching abort signal", async (t) => {
  let attempts = 0;
  const deadline = new AbortController();
  t.mock.method(AbortSignal, "timeout", () => deadline.signal);
  t.mock.method(globalThis, "fetch", async (_input: unknown, init: RequestInit) => {
    attempts++;
    deadline.abort(new DOMException("Immutable model deadline expired", "TimeoutError"));
    throw init.signal!.reason;
  });
  const provider = createOpenAICompatible({
    name: "saq-codex-proxy", baseURL: url, apiKey: "test",
    fetch: (input, init) => fetchReservedProviderRequest(input, init ?? {}, Date.now() + 1_000),
  });
  await assert.rejects(async () => {
    const result = streamText({ model: provider("gpt-6-luna"), prompt: "Saved material", maxRetries: 2,
      onError: ({ error }) => { assert.ok(APICallError.isInstance(error)); } });
    for await (const part of result.fullStream) if (part.type === "error") throw part.error;
    assert.fail("The streaming request must fail at its immutable deadline");
  }, error => {
    assert.ok(APICallError.isInstance(error));
    assert.equal(error.isRetryable, false);
    assert.match(error.message, /^ANALYSIS_LIMIT: duration exhausted during model invocation$/u);
    assert.ok(error.data instanceof DOMException);
    assert.equal(error.data.name, "TimeoutError");
    return true;
  });
  assert.equal(attempts, 1);
});

test("unknown-usage network failures retain the original error without SDK reclassification or a second invocation", async (t) => {
  let attempts = 0;
  const original = new TypeError("fetch failed", { cause: Object.assign(new Error("socket reset"), { code: "ECONNRESET" }) });
  t.mock.method(globalThis, "fetch", async () => { attempts++; throw original; });
  const provider = createOpenAICompatible({
    name: "saq-codex-proxy", baseURL: url, apiKey: "test",
    fetch: (input, init) => fetchReservedProviderRequest(input, init ?? {}, Date.now() + 1_000),
  });
  await assert.rejects(generateText({ model: provider("gpt-6-luna"), prompt: "Saved material", maxRetries: 2 }), error => {
    assert.ok(APICallError.isInstance(error));
    assert.equal(error.isRetryable, false);
    assert.equal(error.message, original.message);
    assert.equal(error.data, original);
    return true;
  });
  assert.equal(attempts, 1);
  t.mock.restoreAll();
  const response = new Response("accepted", { status: 200 });
  t.mock.method(globalThis, "fetch", async (_input: unknown, init: RequestInit) => {
    assert.equal(init.redirect, "error");
    assert.ok(init.signal);
    return response;
  });
  assert.equal(await fetchReservedProviderRequest(url, {}, Date.now() + 1_000), response);
  assert.equal(response.bodyUsed, false);
});

test("a reserved provider request preserves quota classification and never invokes a model after its deadline", async (t) => {
  let attempts = 0;
  t.mock.method(globalThis, "fetch", async () => {
    attempts++;
    return refusal(429, { code: "usage_limit_reached", message: "Private quota detail" });
  });
  await assert.rejects(fetchReservedProviderRequest(url, {}, Date.now() + 1_000), error => {
    assert.ok(APICallError.isInstance(error));
    assert.match(error.message, /^ANALYSIS_PROVIDER_QUOTA:/u);
    assert.equal(error.isRetryable, false);
    assert.equal(error.responseBody, undefined);
    return true;
  });
  await assert.rejects(fetchReservedProviderRequest(url, {}, Date.now() - 1), /duration exhausted before model invocation/u);
  assert.equal(attempts, 1);
});

test("provider preflight prioritizes the immutable deadline and distinguishes a pending reservation from spent output", () => {
  const pending = { reservedInput: 108522, reservedOutput: 32728, reservedCost: 0.0272162 };
  const before = { ...pending };
  assert.throws(() => assertProviderRequestReady(pending, Date.now() - 1), /duration exhausted before model invocation/u);
  assert.throws(() => assertProviderRequestReady(pending, Date.now() + 60_000), /unconfirmed provider usage; its reservation remains held/u);
  assert.deepEqual(pending, before);
  assert.doesNotThrow(() => assertProviderRequestReady({ reservedInput: 0, reservedOutput: 0, reservedCost: 0 }, Date.now() + 60_000));
});

test("a provider SSE failure after HTTP 200 and partial output stays original, while an explicit SDK stream retry hits the pending reservation", async (t) => {
  for (const streamRetries of [undefined, 1]) {
    const state = { reservedInput: 0, reservedOutput: 0, reservedCost: 0 };
    const held = { reservedInput: 108522, reservedOutput: 32728, reservedCost: 0.0272162 };
    const expiresAt = Date.now() + 60_000;
    let fetchAttempts = 0;
    let boundaryEntries = 0;
    const encoder = new TextEncoder();
    t.mock.method(globalThis, "fetch", async () => {
      fetchAttempts++;
      return new Response(new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode(`data: ${JSON.stringify({ id: "partial-response", model: "gpt-6-luna",
            choices: [{ delta: { role: "assistant", content: "Partial model output" } }] })}\n\n`));
        },
        pull(controller) {
          controller.enqueue(encoder.encode(`data: ${JSON.stringify({
            error: { message: "Original streamed provider failure", type: "upstream_error", code: 503 },
          })}\n\n`));
          controller.close();
        },
      }), { status: 200, headers: { "content-type": "text/event-stream" } });
    });
    const provider = createOpenAICompatible({
      name: "saq-codex-proxy", baseURL: url, apiKey: "test",
      fetch: (input, init) => {
        boundaryEntries++;
        assertProviderRequestReady(state, expiresAt);
        Object.assign(state, held);
        return fetchReservedProviderRequest(input, init ?? {}, expiresAt);
      },
    });
    const observedErrors: unknown[] = [];
    const result = streamText({ model: provider("gpt-6-luna"), prompt: "Saved material", maxRetries: 2, streamRetries,
      onError: ({ error }) => { observedErrors.push(error); } });
    let partialText = "";
    const terminalErrors: unknown[] = [];
    for await (const part of result.fullStream) {
      if (part.type === "text-delta") partialText += part.text;
      if (part.type === "error") terminalErrors.push(part.error);
    }
    assert.equal(partialText, "Partial model output");
    assert.equal(fetchAttempts, 1);
    assert.equal(boundaryEntries, streamRetries === 1 ? 2 : 1);
    assert.deepEqual(state, held);
    assert.ok(observedErrors.some(error => error instanceof Error && error.message === "Original streamed provider failure"));
    assert.equal(terminalErrors.length, 1);
    const failure = terminalErrors[0];
    assert.ok(failure instanceof Error);
    if (streamRetries === 1) assert.match(failure.message, /unconfirmed provider usage; its reservation remains held/u);
    else assert.equal(failure.message, "Original streamed provider failure");
    assert.equal(/output token or model call limit/u.test(failure.message), false);
    t.mock.restoreAll();
  }
});
