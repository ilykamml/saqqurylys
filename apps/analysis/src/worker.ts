import { Worker } from "bullmq";
import Redis from "ioredis";
import { ANALYSIS_QUEUE, analysisRepository, closeDatabase, closeQueues, dispatchPendingJobs, getJob, setJobState, claimProjectOverviewJobInput, publishProjectOverview } from "../../../packages/db/src/index.js";
import { requireRedisUrl } from "../../../packages/config/src/index.js";
import { subjectSchema } from "../../../packages/analysis-contracts/src/index.js";
import type { AnalysisRequest, AnalysisRunner } from "../../../packages/analysis-contracts/src/index.js";
import { isDatabaseConnectionError } from "../../../packages/db/src/client.js";
import { getAnalysisConfiguration } from "./config.js";
import { EveAnalysisRunner } from "./eve-runner.js";
import { processAnalysisJob } from "./pipeline.js";
import { runProjectOverview } from "./project-overview.js";

export async function startAnalysisWorker(runner?: AnalysisRunner): Promise<Worker<AnalysisRequest> | undefined> {
  const config = await getAnalysisConfiguration();
  const connection = new Redis(requireRedisUrl(), { maxRetriesPerRequest: null });
  const shutdown = new AbortController();
  const worker = new Worker<AnalysisRequest>(ANALYSIS_QUEUE, async (job) => {
    const input = job.data;
    subjectSchema.parse(input.subject);
    if (typeof input.jobId !== "string" || !Array.isArray(input.sourceVersionIds) || !input.sourceVersionIds.every((value) => typeof value === "string") || typeof input.rulesVersion !== "string" || typeof input.analysisVersion !== "string") throw new Error("Invalid analysis job payload");
    const overviewJob = (await getJob(input.jobId))?.kind === "project_overview";
    if (input.subject.type === "project" && !overviewJob) {
      const durable = await getJob(input.jobId);
      if (durable) await setJobState(input.jobId, { status: "cancelled", stage: "project_analysis_retired", error: "Project model analysis has been retired", result: { status: "cancelled", reason: "project_analysis_retired" } });
      return { status: "cancelled", reason: "project_analysis_retired" };
    }
    const cancellation = new AbortController();
    const dependency = new AbortController();
    const signal = AbortSignal.any([shutdown.signal, cancellation.signal, dependency.signal]);
    let monitor: NodeJS.Timeout | undefined;
    let checking: Promise<void> | undefined;
    try {
      signal.throwIfAborted();
      const durable = await getJob(input.jobId);
      if (!durable || durable.cancelRequested || durable.status === "cancelled") return { status: "cancelled" };
      if (!overviewJob) await setJobState(input.jobId, { status: "running", stage: "analysis", progress: 5, error: null });
      monitor = setInterval(() => {
        if (checking) return;
        checking = (async () => {
          try {
            const current = await getJob(input.jobId);
            if (current?.cancelRequested || current?.status === "cancelled") cancellation.abort(new Error("Operator cancelled this job"));
          } catch (error) { dependency.abort(error); }
        })().finally(() => { checking = undefined; });
      }, 2_000);
      monitor.unref();
      if (overviewJob) {
        const overviewInput = await claimProjectOverviewJobInput(input.jobId);
        if (overviewInput === 'deferred') return { status: "waiting" };
        if (!overviewInput) {
          const result = { status: "superseded" };
          await setJobState(input.jobId, { status: "completed", stage: result.status, progress: 100, result });
          return result;
        }
        const overview = await runProjectOverview(overviewInput, signal);
        signal.throwIfAborted();
        const result = await publishProjectOverview(input.jobId, overview);
        await setJobState(input.jobId, { status: result.status === "cancelled" ? "cancelled" : "completed", stage: result.status, progress: 100, result: { ...result, usage: overview.usage }, error: null, costUsd: overview.usage.costUsd });
        return result;
      }
      const result = await processAnalysisJob(input, { repository: analysisRepository, runner: runner ?? new EveAnalysisRunner(cancellation.signal), model: config.model, limits: config.limits, signal });
      const current = await getJob(input.jobId);
      if (current?.cancelRequested) await setJobState(input.jobId, { status: "cancelled", stage: "cancelled", result });
      else if (result.status === "published" || result.status === "already_published" || result.status === "superseded") await setJobState(input.jobId, { status: "completed", stage: result.status, progress: 100, result, error: null, costUsd: result.usage?.costUsd ?? null });
      else if (result.status === "failed" || result.status === "needs_configuration" || result.status === "limit_exceeded") await setJobState(input.jobId, { status: result.status === "needs_configuration" ? "needs_configuration" : result.code === "dependency_missing" ? "waiting" : "failed", stage: result.code, result, error: result.message });
      return result;
    } catch (error) {
      if (cancellation.signal.aborted) {
        await setJobState(input.jobId, { status: "cancelled", stage: "cancelled" });
        return { status: "cancelled" };
      }
      if (shutdown.signal.aborted || dependency.signal.aborted || isDatabaseConnectionError(error)) {
        // The durable queued/running job and its saved invocation remain dispatchable with the same ID.
        console.error(JSON.stringify({ event: "analysis_job_interrupted", jobId: input.jobId, message: error instanceof Error ? error.message : "Analysis interrupted" }));
        return { status: "interrupted" };
      }
      const current = await getJob(input.jobId);
      if (current?.cancelRequested || current?.status === "cancelled") return { status: "cancelled" };
      if (current?.status === "completed") return current.result;
      if (overviewJob && error instanceof Error && (error.message.startsWith("PROJECT_OVERVIEW_NEEDS_CONFIGURATION:") || error.message.startsWith("PROJECT_OVERVIEW_MODEL_MISMATCH:"))) {
        const result = { status: "needs_configuration", message: error.message };
        await setJobState(input.jobId, { status: "needs_configuration", stage: "overview_configuration", error: error.message, result });
        return result;
      }
      await setJobState(input.jobId, { status: "failed", stage: "worker_error", error: error instanceof Error ? error.message : "Analysis worker failed" });
      throw error;
    } finally {
      clearInterval(monitor);
      await checking;
    }
  }, { connection, autorun: false, concurrency: config.workerConcurrency, lockDuration: Math.max(300_000, config.limits.maxDurationMs + 30_000) });
  worker.on("error", (error) => console.error(JSON.stringify({ event: "analysis_worker_error", message: error.message })));
  worker.on("completed", (job, result) => console.log(JSON.stringify({ event: "analysis_job_completed", jobId: job.id, status: result?.status })));
  let started = false;
  let dispatch: NodeJS.Timeout | undefined;
  let stopping: Promise<void> | undefined;
  const reportStopFailure = (error: unknown) => {
    process.exitCode = 1;
    console.error(JSON.stringify({ event: "analysis_worker_stop_failed", message: error instanceof Error ? error.message : "Worker shutdown failed" }));
  };
  const onSignal = () => { void stop().catch(reportStopFailure); };
  const stop = (): Promise<void> => {
    if (stopping) return stopping;
    clearInterval(dispatch);
    shutdown.abort(new Error("Analysis worker stopping"));
    stopping = (async () => {
      const closingWorker = worker.close(!started);
      if (!started || connection.status !== "ready") connection.disconnect();
      const results = await Promise.allSettled([closingWorker, closeQueues()]);
      connection.disconnect();
      await closeDatabase();
      process.off("SIGINT", onSignal);
      process.off("SIGTERM", onSignal);
      const failures = results.filter(result => result.status === "rejected").map(result => result.reason);
      if (failures.length) throw new AggregateError(failures, "Analysis worker shutdown failed");
    })();
    return stopping;
  };
  // If Redis disappears during graceful close, reject pending commands instead of waiting in its offline queue.
  connection.on("close", () => { if (shutdown.signal.aborted) connection.disconnect(); });
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);
  try {
    await worker.waitUntilReady();
    if (shutdown.signal.aborted) { await stop(); return; }
    await dispatchPendingJobs();
    if (shutdown.signal.aborted) { await stop(); return; }
    started = true;
    void worker.run().catch(error => {
      process.exitCode = 1;
      console.error(JSON.stringify({ event: "analysis_worker_stopped", message: error instanceof Error ? error.message : "Worker processing stopped" }));
      void stop().catch(reportStopFailure);
    });
    dispatch = setInterval(() => { void dispatchPendingJobs().catch((error: unknown) => console.error(JSON.stringify({ event: "analysis_dispatch_failed", message: error instanceof Error ? error.message : "Queue dispatch failed" }))); }, 15_000);
    dispatch.unref();
    console.log(JSON.stringify({ event: "analysis_worker_ready", queue: ANALYSIS_QUEUE, model: config.model, concurrency: config.workerConcurrency, configurationMissing: config.missing }));
    return worker;
  } catch (error) {
    const interrupted = shutdown.signal.aborted;
    try { await stop(); } catch (cleanupError) { reportStopFailure(cleanupError); }
    if (!interrupted) throw error;
  }
}
