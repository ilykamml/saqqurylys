import { defineHook } from "eve/hooks";
import { authenticatedSnapshot, budget } from "../lib/runtime.js";

export default defineHook({
  events: {
    async "step.started"(_event, ctx) {
      try {
        const snapshot = await authenticatedSnapshot(ctx.session.auth.current?.attributes);
        const state = budget.get();
        if (state.inputTokens >= snapshot.limits.maxInputTokens || state.outputTokens >= snapshot.limits.maxOutputTokens || state.costUsd >= snapshot.limits.maxCostUsd || state.requests >= 8 || Date.now() >= snapshot.expiresAt) ctx.cancel();
      } catch { ctx.cancel(); }
    },
    async "step.completed"(event, ctx) {
      const usage = event.data.usage;
      if (usage?.inputTokens === undefined || usage.outputTokens === undefined) return;
      const snapshot = await authenticatedSnapshot(ctx.session.auth.current?.attributes);
      const actualCost = usage.costUsd ?? (usage.inputTokens * snapshot.limits.inputUsdPerMillion + usage.outputTokens * snapshot.limits.outputUsdPerMillion) / 1_000_000;
      budget.update((state) => ({ ...state, inputTokens: Math.max(0, state.inputTokens - state.reservedInput + usage.inputTokens!), outputTokens: Math.max(0, state.outputTokens - state.reservedOutput + usage.outputTokens!), costUsd: Math.max(0, state.costUsd - state.reservedCost + actualCost), reservedInput: 0, reservedOutput: 0, reservedCost: 0 }));
    },
  },
});
