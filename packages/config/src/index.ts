import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { RULES_VERSION } from "../../analysis-contracts/src/types.js";

if (existsSync(resolve(process.cwd(), '.env'))) process.loadEnvFile(resolve(process.cwd(), '.env'));

export interface RuntimeConfig {
  demoMode: boolean;
  researchAnalysisEnabled: boolean;
  databaseUrl: string | null;
  redisUrl: string | null;
  storageDir: string;
  timezone: string;
  analysisHour: number;
  collectorConcurrency: number;
  collectorMaxRequests: number;
  analysisRulesVersion: string;
  analysisVersion: string;
}

/** Internal access never depends on the domain PostgreSQL/Redis configuration. */
export function getInternalDbPath(): string {
  return resolve(process.env.INTERNAL_DB_PATH || resolve(process.env.STORAGE_DIR || './storage', 'internal.sqlite'));
}

export function getConfig(): RuntimeConfig {
  const demo = process.env.DEMO_MODE;
  if (demo !== undefined && demo !== 'true' && demo !== 'false') throw new Error('DEMO_MODE должен быть true или false');
  const researchAnalysis = process.env.RESEARCH_ANALYSIS_ENABLED;
  if (researchAnalysis !== undefined && researchAnalysis !== 'true' && researchAnalysis !== 'false') throw new Error('RESEARCH_ANALYSIS_ENABLED должен быть true или false');
  const timezone = process.env.SERVICE_TIMEZONE || 'Asia/Almaty';
  new Intl.DateTimeFormat('ru', { timeZone: timezone }).format();
  const analysisHour = Number(process.env.ANALYSIS_HOUR ?? 1);
  const collectorConcurrency = Number(process.env.COLLECTOR_CONCURRENCY ?? 2);
  const collectorMaxRequests = Number(process.env.COLLECTOR_MAX_REQUESTS ?? 100);
  if (!Number.isInteger(analysisHour) || analysisHour < 0 || analysisHour > 23) throw new Error('ANALYSIS_HOUR должен быть целым числом от 0 до 23');
  if (!Number.isInteger(collectorConcurrency) || collectorConcurrency < 1 || collectorConcurrency > 16) throw new Error('COLLECTOR_CONCURRENCY должен быть от 1 до 16');
  if (!Number.isInteger(collectorMaxRequests) || collectorMaxRequests < 1 || collectorMaxRequests > 1000) throw new Error('COLLECTOR_MAX_REQUESTS должен быть от 1 до 1000');
  return {
    demoMode: demo === 'true',
    researchAnalysisEnabled: researchAnalysis !== 'false',
    databaseUrl: process.env.DATABASE_URL || null,
    redisUrl: process.env.REDIS_URL || null,
    storageDir: resolve(process.env.STORAGE_DIR || './storage'),
    timezone,
    analysisHour,
    collectorConcurrency,
    collectorMaxRequests,
    analysisRulesVersion: process.env.ANALYSIS_RULES_VERSION || RULES_VERSION,
    analysisVersion: process.env.ANALYSIS_VERSION || 'evidence-1',
  };
}

export function requireDatabaseUrl(): string {
  const url = getConfig().databaseUrl;
  if (!url) throw new Error('DATABASE_URL не настроен. Для автономной демонстрации укажите DEMO_MODE=true явно.');
  const parsed = new URL(url);
  if (parsed.protocol !== 'postgres:' && parsed.protocol !== 'postgresql:') throw new Error('DATABASE_URL должен быть PostgreSQL URL');
  return url;
}

export function requireRedisUrl(): string {
  const url = getConfig().redisUrl;
  if (!url) throw new Error('REDIS_URL не настроен: очередь недоступна');
  const parsed = new URL(url);
  if (parsed.protocol !== 'redis:' && parsed.protocol !== 'rediss:') throw new Error('REDIS_URL должен быть Redis URL');
  return url;
}
