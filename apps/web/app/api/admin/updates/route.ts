import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { assertCsrf, assertSameOrigin, readRequestSession } from "../../../../lib/auth";
import { isAdminHost } from "../../../../lib/host-policy";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const execFileAsync = promisify(execFile);
const deployCommand = "/usr/local/sbin/saq-demo-deploy";
const sudo = "/usr/bin/sudo";

type CommandResult = { stdout: string; stderr: string };
async function run(args: string[], timeout: number): Promise<string> {
  const result = await execFileAsync(sudo, ["-n", ...args], { timeout, maxBuffer: 16 * 1024, encoding: "utf8" }) as CommandResult;
  return result.stdout;
}
function configuredForInstalledDemo(): boolean {
  if (process.env.NODE_ENV !== "production" || process.env.DEMO_MODE !== "true") return false;
  try {
    const app = new URL(process.env.APP_ORIGIN ?? ""); const admin = new URL(process.env.ADMIN_ORIGIN ?? "");
    return app.origin === "https://saqurylys.help" && admin.origin === "https://ozek.saqurylys.help";
  } catch { return false; }
}
function parse(output: string): Record<string, string> {
  return Object.fromEntries(output.trim().split(/\r?\n/u).flatMap(line => {
    const index = line.indexOf("=");
    return index > 0 ? [[line.slice(0, index), line.slice(index + 1)]] : [];
  }));
}

// Keep journal detail to fixed deployment outcome lines; arbitrary command output can contain secrets.
function publicJournal(output: string): string[] {
  const safeLines = [
    /^Deployed main [0-9a-f]{40} build=\S+ previous=\/\S+$/u,
    /^Unchanged main [0-9a-f]{40}; no build or restart$/u,
    /^Skipping failed main [0-9a-f]{40}; inspect journal, then use retry explicitly$/u,
    /^Demo deployment failed \(status \d+\); main=(?:[0-9a-f]{40}|unknown); active=\/\S+$/u,
    /^Activation failed; stopping demo instead of restoring an unverified, possibly public release$/u,
  ];
  return output.split(/\r?\n/u).filter(line => safeLines.some(pattern => pattern.test(line))).slice(-12);
}

async function authorize(request: Request) {
  if (!isAdminHost(request.headers)) return { response: Response.json({ error: "not_found" }, { status: 404 }) };
  const actor = await readRequestSession(request);
  if (!actor) return { response: Response.json({ error: "unauthorized" }, { status: 401 }) };
  if (actor.role !== "admin") return { response: Response.json({ error: "forbidden" }, { status: 403 }) };
  return { actor };
}

export async function GET(request: Request) {
  const auth = await authorize(request);
  if ("response" in auth) return auth.response;
  if (!configuredForInstalledDemo()) return Response.json({ configured: false, reason: "installation_unavailable" }, { headers: { "Cache-Control": "private, no-store" } });
  try {
    const values = parse(await run([deployCommand, "status"], 10_000));
    const journal = await run(["/usr/bin/journalctl", "-u", "saq-demo-update.service", "-n", "12", "--no-pager", "-o", "cat"], 10_000);
    return Response.json({
      configured: true,
      installed: values.sha && /^[0-9a-f]{40}$/u.test(values.sha) ? values.sha : null,
      build: values.build ?? null,
      previous: values.previous ?? null,
      failed: values.failed_sha && /^[0-9a-f]{40}$/u.test(values.failed_sha) ? values.failed_sha : null,
      state: values.ActiveState ?? "unknown",
      substate: values.SubState ?? "unknown",
      result: ["active", "activating", "reloading", "deactivating"].includes(values.ActiveState ?? "") ? "running" : values.ExecMainStartTimestamp ? values.Result ?? "unknown" : "not_run",
      exitStatus: values.ExecMainStatus ?? null,
      startedAt: values.ExecMainStartTimestamp ?? null,
      finishedAt: values.ExecMainExitTimestamp ?? null,
      journal: publicJournal(journal),
    }, { headers: { "Cache-Control": "private, no-store" } });
  } catch {
    return Response.json({ configured: false, reason: "installation_unavailable" }, { headers: { "Cache-Control": "private, no-store" } });
  }
}

export async function POST(request: Request) {
  const auth = await authorize(request);
  if ("response" in auth) return auth.response;
  try { assertSameOrigin(request); } catch { return Response.json({ error: "forbidden" }, { status: 403 }); }
  if (!configuredForInstalledDemo()) return Response.json({ configured: false, reason: "installation_unavailable" }, { headers: { "Cache-Control": "private, no-store" } });
  let form: FormData;
  try { form = await request.formData(); } catch { return Response.json({ error: "invalid_request" }, { status: 400 }); }
  try { assertCsrf(form.get("csrf"), auth.actor); } catch { return Response.json({ error: "forbidden" }, { status: 403 }); }
  const action = form.get("action");
  if (action !== "check" && action !== "install") return Response.json({ error: "invalid_action" }, { status: 400 });
  let targetSha = "unknown";
  try {
    if (action === "check") {
      const versions = parse(await run([deployCommand, "check"], 180_000));
      if (!/^[0-9a-f]{40}$/u.test(versions.installed_sha ?? "") || !/^[0-9a-f]{40}$/u.test(versions.main_sha ?? "") || !["true", "false"].includes(versions.changed ?? "")) throw new Error("Invalid deployment revision response");
      targetSha = versions.main_sha;
      console.info(`[admin-update] actor=${auth.actor.id} action=check main_sha=${targetSha} result=${versions.changed}`);
      return Response.json({ configured: true, ...versions }, { headers: { "Cache-Control": "private, no-store" } });
    }
    const service = parse(await run([deployCommand, "status"], 10_000));
    if (service.ActiveState && service.ActiveState !== "inactive" && service.ActiveState !== "failed") return Response.json({ error: "update_running" }, { status: 409 });
    const versions = parse(await run([deployCommand, "check"], 180_000));
    if (!/^[0-9a-f]{40}$/u.test(versions.installed_sha ?? "") || !/^[0-9a-f]{40}$/u.test(versions.main_sha ?? "") || !["true", "false"].includes(versions.changed ?? "")) throw new Error("Invalid deployment revision response");
    targetSha = versions.main_sha;
    if (versions.changed !== "true") {
      console.info(`[admin-update] actor=${auth.actor.id} action=install main_sha=${targetSha} result=no_update`);
      return Response.json({ error: "no_update" }, { status: 409 });
    }
    if (service.failed_sha === targetSha) {
      console.info(`[admin-update] actor=${auth.actor.id} action=install main_sha=${targetSha} result=failed_revision`);
      return Response.json({ error: "failed_revision" }, { status: 409 });
    }
    const latestService = parse(await run([deployCommand, "status"], 10_000));
    if (latestService.ActiveState && latestService.ActiveState !== "inactive" && latestService.ActiveState !== "failed") return Response.json({ error: "update_running" }, { status: 409 });
    console.info(`[admin-update] actor=${auth.actor.id} action=install main_sha=${versions.main_sha} result=requested`);
    await run(["/usr/bin/systemctl", "start", "--no-block", "saq-demo-update.service"], 10_000);
    console.info(`[admin-update] actor=${auth.actor.id} action=install main_sha=${versions.main_sha} result=accepted`);
    return Response.json({ configured: true, accepted: true, main_sha: versions.main_sha }, { headers: { "Cache-Control": "private, no-store" } });
  } catch {
    console.info(`[admin-update] actor=${auth.actor.id} action=${action} main_sha=${targetSha} result=failed`);
    return Response.json({ error: "update_unavailable" }, { status: 503 });
  }
}
