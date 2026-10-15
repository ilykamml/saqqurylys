import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import test from "node:test";

for (const command of ["worker", "run"] as const) {
  test(`analysis ${command} rejects demo mode before accessing working queues or materials`, () => {
    const result = spawnSync(process.execPath, ["--import", "tsx", fileURLToPath(new URL("./index.ts", import.meta.url)), command, ...(command === "run" ? ["material", "mode-check-material"] : [])], {
      cwd: fileURLToPath(new URL("../../../", import.meta.url)),
      env: { ...process.env, DEMO_MODE: "true", DATABASE_URL: "postgresql://mode:mode@127.0.0.1:1/mode", REDIS_URL: "redis://127.0.0.1:1" },
      encoding: "utf8",
      timeout: 15_000,
    });
    assert.equal(result.status, 1, result.stderr);
    const failure = JSON.parse(result.stderr.trim());
    assert.equal(failure.status, "failed");
    assert.match(failure.message, /\bDEMO_MODE=false\b/);
  });
}
