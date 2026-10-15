import { defineState } from "eve/context";
import { loadSnapshot } from "../../../src/snapshot.js";
import type { ExecutionSnapshot } from "../../../src/snapshot.js";

export const budget = defineState("saq.analysis.budget", () => ({ inputTokens: 0, outputTokens: 0, costUsd: 0, requests: 0, toolCalls: 0, toolCharacters: 0, upperBound: false, reservedInput: 0, reservedOutput: 0, reservedCost: 0 }));

export async function authenticatedSnapshot(attributes: Record<string, unknown> | undefined): Promise<ExecutionSnapshot> {
  return loadSnapshot(attributes?.snapshotId);
}

export function chargeToolRead(snapshot: ExecutionSnapshot, characterCount: number, countCall = true): void {
  const state = budget.get();
  if ((countCall && state.toolCalls >= snapshot.limits.maxToolCalls) || state.toolCharacters + characterCount > snapshot.limits.maxToolCharacters || Date.now() > snapshot.expiresAt) throw new Error("ANALYSIS_LIMIT: material tool budget exhausted");
  budget.update((current) => ({ ...current, toolCalls: current.toolCalls + Number(countCall), toolCharacters: current.toolCharacters + characterCount }));
}
