import { spawn } from "node:child_process";
import { resolve } from "node:path";
import { z } from "zod";

const resultSchema = z.object({
  status: z.enum(["available", "needs_configuration", "needs_authentication", "forbidden", "rate_limited", "error"]),
  message: z.string().max(500), fetchedAt: z.string(),
  posts: z.array(z.unknown()).max(100), before: z.string().regex(/^\d{1,12}$/).optional(),
});

/** An explicit account transport: never logs in or falls back to public previews. */
export async function collectTelegramHistory(channel: string, query: string, before: string | undefined, limit: number, signal?: AbortSignal) {
  const root = process.env.SAQ_ROOT_DIR || process.cwd();
  const child = spawn(process.env.TELEGRAM_PYTHON_EXECUTABLE || process.env.HTML_PYTHON_EXECUTABLE || resolve(root, ".eve/html-venv/bin/python"),
    ["-I", resolve(root, "packages/connectors/telegram_collect.py")], { stdio: ["pipe", "pipe", "pipe"], shell: false });
  const chunks: Buffer[] = [];
  let size = 0;
  let failure: Error | undefined;
  const abort = () => { failure ??= new Error("Telethon collection cancelled or exceeded 45 seconds"); child.kill("SIGKILL"); };
  const timer = setTimeout(abort, 45_000);
  signal?.addEventListener("abort", abort, { once: true });
  // Python exceptions may contain account details: never relay stderr to source records/logs.
  child.stderr.resume();
  child.stdin.on("error", () => { /* Process close reports early exit. */ });
  child.stdout.on("data", (chunk: Buffer) => {
    size += chunk.length;
    if (size > 8 * 1024 * 1024) { failure ??= new Error("Telethon output exceeded 8 MiB"); child.kill("SIGKILL"); }
    else chunks.push(chunk);
  });
  child.on("error", () => { failure ??= new Error("Telethon Python runtime is unavailable; configure TELEGRAM_PYTHON_EXECUTABLE"); });
  const closed = new Promise<void>((complete, reject) => child.on("close", code => {
    clearTimeout(timer);
    signal?.removeEventListener("abort", abort);
    if (failure) reject(failure);
    else if (code !== 0) reject(new Error("Telethon collector failed; check operator configuration without exposing account secrets"));
    else complete();
  }));
  child.stdin.end(JSON.stringify({ channel, query, before, limit }));
  if (signal?.aborted) abort();
  await closed;
  return resultSchema.parse(JSON.parse(Buffer.concat(chunks).toString("utf8")));
}
