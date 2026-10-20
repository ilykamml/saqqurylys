import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { getConfig } from "../../../packages/config/src/index.js";
import type { AnalysisLimits } from "../../../packages/analysis-contracts/src/index.js";

export interface AnalysisConfiguration {
  model: string;
  baseUrl: string;
  apiKey: string;
  eveUrl: string;
  serviceToken: string;
  storageDir: string;
  maxPageReviewCharacters: number;
  workerConcurrency: number;
  limits: AnalysisLimits;
  missing: string[];
}

export async function getAnalysisConfiguration(): Promise<AnalysisConfiguration> {
  const runtime = getConfig();
  const root = process.env.SAQ_ROOT_DIR || process.cwd();
  const positive = (name: string, fallback: number, maximum: number, integer = true): number => {
    const value = Number(process.env[name] ?? fallback);
    if (!Number.isFinite(value) || value <= 0 || value > maximum || (integer && !Number.isInteger(value))) throw new Error(`${name} must be ${integer ? "a positive integer" : "positive"} and at most ${maximum}`);
    return value;
  };
  const workerConcurrency = Number(process.env.ANALYSIS_WORKER_CONCURRENCY ?? 30);
  if (!Number.isSafeInteger(workerConcurrency) || workerConcurrency < 1) throw new Error("ANALYSIS_WORKER_CONCURRENCY must be a positive safe integer");
  const rate = (name: string): number => {
    const value = Number(process.env[name] ?? 0);
    if (!Number.isFinite(value) || value < 0 || value > 10_000) throw new Error(`${name} must be a nonnegative USD rate per million tokens`);
    return value;
  };
  let apiKey = process.env.ANALYSIS_API_KEY ?? "";
  if (!apiKey) {
    try { apiKey = (await readFile(resolve(root, process.env.ANALYSIS_API_KEY_FILE || ".eve/codex-proxy/client-key"), "utf8")).trim(); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  }
  const baseUrl = process.env.ANALYSIS_BASE_URL || "http://127.0.0.1:8317/v1";
  const eveUrl = process.env.ANALYSIS_EVE_URL || "http://127.0.0.1:3002";
  for (const value of [baseUrl, eveUrl]) {
    const url = new URL(value);
    if (!(["http:", "https:"].includes(url.protocol)) || url.username || url.password || url.search || url.hash) throw new Error("Analysis endpoints require an HTTP(S) URL without embedded credentials or query parameters");
    if (url.protocol === "http:" && !["127.0.0.1", "localhost", "[::1]", "codex-proxy", "analysis-eve"].includes(url.hostname)) throw new Error("Non-local analysis endpoints require HTTPS");
  }
  const missing: string[] = [];
  if (!apiKey) missing.push("ANALYSIS_API_KEY or ANALYSIS_API_KEY_FILE: local proxy client key");
  const serviceToken = process.env.ANALYSIS_SERVICE_TOKEN || "";
  if (serviceToken.length < 32) missing.push("ANALYSIS_SERVICE_TOKEN: internal service secret of at least 32 characters");
  if (process.env.ANALYSIS_INPUT_USD_PER_MILLION === undefined || process.env.ANALYSIS_OUTPUT_USD_PER_MILLION === undefined) missing.push("ANALYSIS_INPUT_USD_PER_MILLION and ANALYSIS_OUTPUT_USD_PER_MILLION: explicit rates, or 0 for subscription-based access");
  return {
    model: process.env.ANALYSIS_MODEL || "gpt-6-luna", baseUrl, apiKey, eveUrl, serviceToken,
    storageDir: runtime.storageDir,
    maxPageReviewCharacters: positive("ANALYSIS_MAX_PAGE_REVIEW_CHARACTERS", 100_000, 100_000),
    workerConcurrency,
    missing,
    limits: {
      maxDurationMs: positive("ANALYSIS_MAX_DURATION_MS", 180_000, 900_000),
      maxInputTokens: positive("ANALYSIS_MAX_INPUT_TOKENS", 500_000, 1_000_000),
      maxOutputTokens: positive("ANALYSIS_MAX_OUTPUT_TOKENS", 40_000, 100_000),
      maxCostUsd: positive("ANALYSIS_MAX_COST_USD", 2, 100, false),
      inputUsdPerMillion: rate("ANALYSIS_INPUT_USD_PER_MILLION"), outputUsdPerMillion: rate("ANALYSIS_OUTPUT_USD_PER_MILLION"),
      maxToolCalls: positive("ANALYSIS_MAX_TOOL_CALLS", 12, 50),
      maxToolCharacters: positive("ANALYSIS_MAX_TOOL_CHARACTERS", 40_000, 200_000),
      maxMaterialCharacters: positive("ANALYSIS_MAX_MATERIAL_CHARACTERS", 24_000, 100_000),
      maxMaterials: positive("ANALYSIS_MAX_MATERIALS", 100, 500),
    },
  };
}

export async function checkAnalysisReadiness(requestedModel?: string): Promise<{ status: "ready" | "needs_configuration" | "unavailable"; model: string; code: string; message: string; missing: string[] }> {
  const config = await getAnalysisConfiguration();
  const model = requestedModel ?? config.model;
  if (config.missing.length) return { status: "needs_configuration", model, code: "analysis_configuration_missing", message: "Настройка доступа к модели не завершена. Готовые отчеты остаются доступными.", missing: config.missing };
  try {
    const response = await fetch(`${config.baseUrl.replace(/\/$/, "")}/models`, { headers: { authorization: `Bearer ${config.apiKey}` }, signal: AbortSignal.timeout(8_000), redirect: "error" });
    if ([401, 403].includes(response.status)) return { status: "needs_configuration", model, code: "codex_authorization_required", message: "Прокси отклонил доступ. Проверьте локальный ключ и выполните вход Codex по коду устройства.", missing: ["Codex device authorization and a valid local proxy client key"] };
    if (!response.ok) return { status: "unavailable", model, code: "proxy_unavailable", message: `Прокси вернул HTTP ${response.status}.`, missing: [] };
    const body = await response.json() as { data?: { id?: string }[] };
    if (!Array.isArray(body.data) || !body.data.some((entry) => entry.id === model)) return { status: "needs_configuration", model, code: "requested_model_unavailable", message: `Точная модель ${model} не опубликована прокси. Нужен вход Codex с доступом к ней; другая модель не подставляется.`, missing: [`Codex account access to ${model}`] };
    const health = await fetch(`${config.eveUrl.replace(/\/$/, "")}/eve/v1/health`, { signal: AbortSignal.timeout(5_000), redirect: "error" });
    if (!health.ok) return { status: "unavailable", model, code: "eve_unavailable", message: `Сервис анализа eve вернул HTTP ${health.status}.`, missing: [] };
    const healthBody = await health.json() as { ok?: boolean; status?: string; workflowId?: string };
    if (healthBody.ok !== true || healthBody.status !== "ready" || typeof healthBody.workflowId !== "string") return { status: "unavailable", model, code: "invalid_eve_health", message: "Адрес сервиса не вернул ожидаемый ответ eve. Проверьте ANALYSIS_EVE_URL.", missing: [] };
    return { status: "ready", model, code: "ready", message: "Прокси публикует нужную модель, сервис eve доступен. Фактический доступ проверяется самим вызовом.", missing: [] };
  } catch (error) {
    return { status: "unavailable", model, code: "analysis_service_unreachable", message: error instanceof Error ? error.message : "Сервис модели или eve недоступен.", missing: [] };
  }
}
