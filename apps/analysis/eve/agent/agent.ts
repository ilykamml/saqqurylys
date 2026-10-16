import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import { defineAgent, defineDynamic } from "eve";
import { getAnalysisConfiguration } from "../../src/config.js";
import { stopExhaustedProviderRetries } from "../../src/provider-errors.js";
import { prepareProviderRequest } from "../../src/request-tokens.js";
import { authenticatedSnapshot, budget } from "./lib/runtime.js";

export default defineAgent({
  defaultTools: false,
  model: defineDynamic({
    events: {
      "step.started": async (_event, ctx) => {
        const snapshot = await authenticatedSnapshot(ctx.session.auth.current?.attributes);
        const config = await getAnalysisConfiguration();
        if (config.missing.length) throw new Error("ANALYSIS_NEEDS_CONFIGURATION: model proxy or internal service access is not configured");
        const provider = createOpenAICompatible({
          name: "saq-codex-proxy", baseURL: config.baseUrl, apiKey: config.apiKey,
          includeUsage: true, supportsStructuredOutputs: true,
          fetch: async (input, init) => {
            const state = budget.get();
            if (typeof init?.body !== "string") throw new Error("ANALYSIS_LIMIT: unaccountable provider request");
            const body = JSON.parse(init.body) as Record<string, unknown>;
            if (body.model !== config.model) throw new Error("ANALYSIS_MODEL_MISMATCH: provider attempted to substitute the configured model");
            const outputLimit = snapshot.limits.maxOutputTokens - state.outputTokens;
            if (outputLimit < 256 || state.requests >= 8) throw new Error("ANALYSIS_LIMIT: output token or model call limit reached");
            body.max_tokens = outputLimit;
            delete body.max_completion_tokens;
            const { encoded, inputTokenReservation, encoding } = prepareProviderRequest(body);
            const reservedCost = (inputTokenReservation * snapshot.limits.inputUsdPerMillion + outputLimit * snapshot.limits.outputUsdPerMillion) / 1_000_000;
            if (state.inputTokens + inputTokenReservation > snapshot.limits.maxInputTokens) throw new Error(`ANALYSIS_LIMIT: reserved input ${state.inputTokens + inputTokenReservation} exceeds ${snapshot.limits.maxInputTokens} (${state.inputTokens} used, ${inputTokenReservation} estimated request tokens, ${encoding})`);
            if (state.costUsd + reservedCost > snapshot.limits.maxCostUsd) throw new Error(`ANALYSIS_LIMIT: reserved cost ${state.costUsd + reservedCost} exceeds ${snapshot.limits.maxCostUsd}`);
            if (Date.now() >= snapshot.expiresAt) throw new Error("ANALYSIS_LIMIT: duration exhausted before model invocation");
            budget.update((current) => ({ ...current, requests: current.requests + 1, inputTokens: current.inputTokens + inputTokenReservation, outputTokens: current.outputTokens + outputLimit, costUsd: current.costUsd + reservedCost, upperBound: true, reservedInput: inputTokenReservation, reservedOutput: outputLimit, reservedCost }));
            const deadlineSignal = AbortSignal.timeout(Math.max(1, snapshot.expiresAt - Date.now()));
            const signal = init.signal ? AbortSignal.any([init.signal, deadlineSignal]) : deadlineSignal;
            return stopExhaustedProviderRetries(await fetch(input, { ...init, body: encoded, signal, redirect: "error" }), config.baseUrl);
          },
        });
        // User-confirmed Codex context capacity; the cumulative analysis budget is separate.
        return { model: provider(config.model), modelContextWindowTokens: 500_000 };
      },
    },
  }),
  // Secondary limits; middleware reserves a conservative local estimate, reconciled with provider usage.
  limits: { maxInputTokensPerSession: 1_000_000, maxOutputTokensPerSession: 100_000, maxTokenCostUsdPerSession: 100, sessionTimeoutMs: 900_000 },
});
