import { Tiktoken } from 'js-tiktoken/lite';
import o200kBase from 'js-tiktoken/ranks/o200k_base';

const tokenizer = new Tiktoken(o200kBase);

/** Local reservation, not provider usage: the proxy's gpt-6-luna alias has no verified encoding mapping. */
export function prepareProviderRequest(body: Record<string, unknown>) {
  const encoded = JSON.stringify(body);
  // Count the complete request: instructions, every message, tool definitions/calls/results,
  // structured-output schemas and other provider fields. Source strings are never special tokens.
  const serializedTokens = tokenizer.encode(encoded, [], []).length;
  const protocolAllowanceTokens = 256 + 12 * (Array.isArray(body.messages) ? body.messages.length : 0)
    + 32 * (Array.isArray(body.tools) ? body.tools.length : 0);
  // JSON already includes its syntax; allow another 10% plus chat/tool framing for the
  // provider's different serialization. Actual usage replaces this estimate after the step.
  const inputTokenReservation = Math.ceil(serializedTokens * 1.1) + protocolAllowanceTokens;
  return { encoded, encoding: 'o200k_base' as const, serializedTokens, protocolAllowanceTokens, inputTokenReservation };
}

/** Enforced on the tokenized real provider body, independently of material packing targets. */
export function assertProviderReservationFits(
  used: { inputTokens: number; costUsd: number },
  limits: { maxInputTokens: number; maxCostUsd: number },
  inputTokenReservation: number,
  reservedCost: number,
  encoding: string,
): void {
  if (used.inputTokens + inputTokenReservation > limits.maxInputTokens) throw new Error(`ANALYSIS_LIMIT: reserved input ${used.inputTokens + inputTokenReservation} exceeds ${limits.maxInputTokens} (${used.inputTokens} used, ${inputTokenReservation} estimated request tokens, ${encoding})`);
  if (used.costUsd + reservedCost > limits.maxCostUsd) throw new Error(`ANALYSIS_LIMIT: reserved cost ${used.costUsd + reservedCost} exceeds ${limits.maxCostUsd}`);
}
