import assert from "node:assert/strict";
import test from "node:test";
import { APICallError } from "ai";
import { stopExhaustedProviderRetries } from "./provider-errors.js";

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
