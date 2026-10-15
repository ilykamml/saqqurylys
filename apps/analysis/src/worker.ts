import { Worker } from "bullmq";
import Redis from "ioredis";
import { ANALYSIS_QUEUE, analysisRepository, closeDatabase, closeQueues, dispatchPendingJobs, getJob, setJobState } from "../../../packages/db/src/index.js";
import { requireRedisUrl } from "../../../packages/config/src/index.js";
import { subjectSchema } from "../../../packages/analysis-contracts/src/index.js";
import type { AnalysisRequest } from "../../../packages/analysis-contracts/src/index.js";
import { getAnalysisConfiguration } from "./config.js";
import { EveAnalysisRunner } from "./eve-runner.js";
import { processAnalysisJob } from "./pipeline.js";

export async function startAnalysisWorker(): Promise<void> {
  const config = await getAnalysisConfiguration();
  const runner = new EveAnalysisRunner();
  const connection = new Redis(requireRedisUrl(), { maxRetriesPerRequest: null });
  const shutdown = new AbortController();
  const worker = new Worker<AnalysisRequest>(ANALYSIS_QUEUE, async (job) => {
    const input = job.data;
    subjectSchema.parse(input.subject);
    if (typeof input.jobId !== "string" || !Array.isArray(input.sourceVersionIds) || !input.sourceVersionIds.every((value) => typeof value === "string") || typeof input.rulesVersion !== "string" || typeof input.analysisVersion !== "string") throw new Error("Invalid analysis job payload");
    const durable = await getJob(input.jobId);
    if (!durable || durable.cancelRequested || durable.status === "cancelled") return { status: "cancelled" };
    await setJobState(input.jobId, { status: "running", stage: "analysis", progress: 5, error: null });
    const cancellation = new AbortController();
    let checking = false;
    const monitor = setInterval(async () => {
      if (checking) return;
      checking = true;
      try { const current = await getJob(input.jobId); if (current?.cancelRequested || current?.status === "cancelled") cancellation.abort(new Error("Operator cancelled this job")); }
      catch (error) { cancellation.abort(error); }
      finally { checking = false; }
    }, 2_000);
    monitor.unref();
    try {
      const result = await processAnalysisJob(input, { repository: analysisRepository, runner, model: config.model, limits: config.limits, signal: AbortSignal.any([shutdown.signal, cancellation.signal]) });
      const current = await getJob(input.jobId);
      if (current?.cancelRequested) await setJobState(input.jobId, { status: "cancelled", stage: "cancelled", result });
      else if (result.status === "published" || result.status === "already_published" || result.status === "superseded") await setJobState(input.jobId, { status: "completed", stage: result.status, progress: 100, result, error: null, costUsd: result.usage?.costUsd ?? null });
      else if (result.status === "failed" || result.status === "needs_configuration" || result.status === "limit_exceeded") await setJobState(input.jobId, { status: result.status === "needs_configuration" ? "needs_configuration" : result.code === "dependency_missing" ? "waiting" : "failed", stage: result.code, result, error: result.message });
      return result;
    } catch (error) {
      await setJobState(input.jobId, { status: "failed", stage: "worker_error", error: error instanceof Error ? error.message : "Analysis worker failed" });
      throw error;
    } finally { clearInterval(monitor); }
  }, { connection, concurrency: 1, lockDuration: Math.max(300_000, config.limits.maxDurationMs + 30_000) });
  worker.on("error", (error) => console.error(JSON.stringify({ event: "analysis_worker_error", message: error.message })));
  worker.on("completed", (job, result) => console.log(JSON.stringify({ event: "analysis_job_completed", jobId: job.id, status: result?.status })));
  const dispatch = setInterval(() => { void dispatchPendingJobs().catch((error: unknown) => console.error(JSON.stringify({ event: "analysis_dispatch_failed", message: error instanceof Error ? error.message : "Queue dispatch failed" }))); }, 15_000);
  dispatch.unref();
  await dispatchPendingJobs();
  console.log(JSON.stringify({ event: "analysis_worker_ready", queue: ANALYSIS_QUEUE, model: config.model, concurrency: 1, configurationMissing: config.missing }));
  const stop = async () => {
    clearInterval(dispatch); shutdown.abort(new Error("Analysis worker stopping"));
    await worker.close(); await connection.quit(); await closeQueues(); await closeDatabase();
  };
  process.once("SIGINT", () => { void stop(); });
  process.once("SIGTERM", () => { void stop(); });
}
