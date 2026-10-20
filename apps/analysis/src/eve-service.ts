import { spawn } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { getConfig } from "../../../packages/config/src/index.js";

const command = process.argv[2] ?? "start";
if (!["build", "start", "dev"].includes(command)) throw new Error("Use analysis:eve build, start or dev");
const root = process.env.SAQ_ROOT_DIR || process.cwd();
const runtime = getConfig();
const binary = resolve(dirname(fileURLToPath(import.meta.resolve("eve/package.json"))), "bin/eve.js");
const port = process.env.ANALYSIS_EVE_PORT || "3002";
if (!/^\d{1,5}$/u.test(port) || Number(port) < 1 || Number(port) > 65_535) throw new Error("ANALYSIS_EVE_PORT must be a valid TCP port");
const arguments_ = command === "dev" ? ["dev", "--no-ui", "--no-default-extensions", "--resume", "--host", "127.0.0.1", "--port", port] : command === "start" ? ["start", "--host", process.env.ANALYSIS_HOST || process.env.ANALYSIS_EVE_HOST || "127.0.0.1", "--port", port] : ["build"];
const child = spawn(process.execPath, [binary, ...arguments_], {
  cwd: resolve(root, "apps/analysis/eve"), stdio: "inherit", shell: false,
  env: { ...process.env, EVE_TELEMETRY_DISABLED: "1", SAQ_ROOT_DIR: root, STORAGE_DIR: runtime.storageDir },
});
process.once("SIGINT", () => child.kill("SIGINT"));
process.once("SIGTERM", () => child.kill("SIGTERM"));
child.once("error", (error) => { console.error(error.message); process.exitCode = 1; });
child.once("exit", (code) => { process.exitCode = code ?? 1; });
