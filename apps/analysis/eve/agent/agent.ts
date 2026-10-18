import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import { defineAgent, defineDynamic } from "eve";
import { getAnalysisConfiguration } from "../../src/config.js";
import { assertProviderRequestReady, fetchReservedProviderRequest } from "../../src/provider-errors.js";
import { assertProviderReservationFits, prepareProviderRequest } from "../../src/request-tokens.js";
import { authenticatedSnapshot, budget } from "./lib/runtime.js";

export default defineAgent({
  defaultTools: false,
  model: defineDynamic({
    events: {
      "step.started": async (_event, ctx) => {
        const snapshot = await authenticatedSnapshot(ctx.session.auth.current?.attributes);
        const config = await getAnalysisConfiguration();
        if (config.missing.length) throw new Error("ANALYSIS_NEEDS_CONFIGURATION: model proxy or internal service access is not configured");
        const model = "pageReview" in snapshot ? snapshot.model : config.model;
        const provider = createOpenAICompatible({
          name: "saq-codex-proxy", baseURL: config.baseUrl, apiKey: config.apiKey,
          includeUsage: true, supportsStructuredOutputs: true,
          fetch: async (input, init) => {
            const state = budget.get();
            assertProviderRequestReady(state, snapshot.expiresAt);
            if (typeof init?.body !== "string") throw new Error("ANALYSIS_LIMIT: unaccountable provider request");
            const body = JSON.parse(init.body) as Record<string, unknown>;
            if (body.model !== model) throw new Error("ANALYSIS_MODEL_MISMATCH: provider attempted to substitute the snapshot model");
            // supportsStructuredOutputs covers response_format, not Eve's reply tool.
            // Constrain the reply before generation instead of repairing the entire material.
            if ("pageReview" in snapshot && Array.isArray(body.tools)) {
              for (const tool of body.tools) {
                if (tool?.type === "function" && tool.function?.name === "eve__reply") tool.function.strict = true;
              }
            }
            const outputLimit = snapshot.limits.maxOutputTokens - state.outputTokens;
            if (outputLimit < 256 || state.requests >= 8) throw new Error("ANALYSIS_LIMIT: output token or model call limit reached");
            body.max_tokens = outputLimit;
            delete body.max_completion_tokens;
            const { encoded, inputTokenReservation, encoding } = prepareProviderRequest(body);
            const reservedCost = (inputTokenReservation * snapshot.limits.inputUsdPerMillion + outputLimit * snapshot.limits.outputUsdPerMillion) / 1_000_000;
            assertProviderReservationFits(state, snapshot.limits, inputTokenReservation, reservedCost, encoding);
            if (Date.now() >= snapshot.expiresAt) throw new Error("ANALYSIS_LIMIT: duration exhausted before model invocation");
            budget.update((current) => ({ ...current, requests: current.requests + 1, inputTokens: current.inputTokens + inputTokenReservation, outputTokens: current.outputTokens + outputLimit, costUsd: current.costUsd + reservedCost, upperBound: true, reservedInput: inputTokenReservation, reservedOutput: outputLimit, reservedCost }));
            return fetchReservedProviderRequest(input, { ...init, body: encoded }, snapshot.expiresAt);
          },
        });
        // User-confirmed Codex context capacity; the cumulative analysis budget is separate.
        return { model: provider(model), modelContextWindowTokens: 500_000 };
      },
    },
  }),
  // Secondary limits; middleware reserves a conservative local estimate, reconciled with provider usage.
  limits: { maxInputTokensPerSession: 1_000_000, maxOutputTokensPerSession: 100_000, maxTokenCostUsdPerSession: 100, sessionTimeoutMs: 900_000 },
});
