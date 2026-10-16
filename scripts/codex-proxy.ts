import { createHash, randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { chmod, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { spawn } from 'node:child_process';

// Upstream release and GitHub's published asset digest, never a floating download.
const VERSION = '8.0.29';
const SHA256 = '78a277a5e74495103147a138d530c33d72c17b213d2538e474b1860eb3c4bc34';
const URL = `https://github.com/router-for-me/CLIProxyAPI/releases/download/v${VERSION}/CLIProxyAPI_${VERSION}_linux_amd64.tar.gz`;
if (existsSync('.env')) process.loadEnvFile('.env');
const directory = resolve(process.env.CODEX_PROXY_DIR || '.eve/codex-proxy');
const binary = join(directory, 'cli-proxy-api');
const config = join(directory, 'config.yaml');
const keyFile = resolve(process.env.ANALYSIS_API_KEY_FILE || join(directory, 'client-key'));
const command = process.argv[2] || 'status';

function run(executable: string, args: string[]): Promise<number> {
  const { promise, resolve: accept, reject } = Promise.withResolvers<number>();
  const child = spawn(executable, args, { stdio: 'inherit' });
  const forward = () => child.kill('SIGTERM');
  process.once('SIGTERM', forward);
  process.once('SIGINT', forward);
  child.once('error', reject);
  child.once('exit', code => {
    process.removeListener('SIGTERM', forward);
    process.removeListener('SIGINT', forward);
    accept(code ?? 1);
  });
  return promise;
}

async function setup(): Promise<void> {
  if (process.platform !== 'linux' || process.arch !== 'x64') {
    throw new Error('Pinned automatic setup supports Linux x64. Install the matching upstream release manually and set CODEX_PROXY_DIR.');
  }
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await mkdir(join(directory, 'auth'), { recursive: true, mode: 0o700 });
  const archive = join(directory, 'release.tar.gz');
  let bytes: Buffer;
  if (existsSync(archive)) bytes = await readFile(archive);
  else {
    const response = await fetch(URL, { signal: AbortSignal.timeout(90_000) });
    if (!response.ok) throw new Error(`Release download failed: HTTP ${response.status}`);
    bytes = Buffer.from(await response.arrayBuffer());
  }
  if (createHash('sha256').update(bytes).digest('hex') !== SHA256) {
    throw new Error('Proxy release checksum mismatch; refusing to execute it.');
  }
  await writeFile(archive, bytes, { mode: 0o600 });
  const code = await run('tar', ['-xzf', archive, '-C', directory, 'cli-proxy-api']);
  if (code !== 0) throw new Error(`Release extraction failed: ${code}`);
  await chmod(binary, 0o700);
  await configure();
  console.log(`CLIProxyAPI ${VERSION} installed with verified checksum. Local API: http://127.0.0.1:8317/v1`);
  console.log('Existing Codex authorization is preserved. Use npm run proxy:login if subscription sign-in is needed.');
}

async function configure(): Promise<void> {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await chmod(directory, 0o700);
  await mkdir(join(directory, 'auth'), { recursive: true, mode: 0o700 });
  if (!existsSync(keyFile)) {
    await mkdir(resolve(keyFile, '..'), { recursive: true, mode: 0o700 });
    await writeFile(keyFile, randomBytes(32).toString('hex'), { mode: 0o600, flag: 'wx' });
  }
  const apiKey = process.env.ANALYSIS_API_KEY || (await readFile(keyFile, 'utf8')).trim();
  if (apiKey.length < 24) throw new Error('Use a randomly generated local proxy API key of at least 24 characters.');
  const yaml = `config-version: 8\nserver:\n  host: ${JSON.stringify(process.env.CODEX_PROXY_HOST || '127.0.0.1')}\n  port: 8317\n  max-request-body-bytes: 2097152\nmanagement:\n  allow-remote: false\n  secret-key: ""\n  disable-control-panel: true\naccess:\n  api-keys:\n    - ${JSON.stringify(apiKey)}\noauth:\n  auth-dir: ${JSON.stringify(join(directory, 'auth'))}\nrouting:\n  retry:\n    request-retry: 0\n    max-retry-interval: 0\nobservability:\n  logs:\n    debug: false\n    request-log: false\n`;
  const pending = join(directory, `.config-${randomBytes(8).toString('hex')}.yaml`);
  await writeFile(pending, yaml, { mode: 0o600, flag: 'wx' });
  try { await rename(pending, config); }
  finally { await rm(pending, { force: true }); }
  console.log('Proxy configured: Codex subscription only; upstream API keys are not used.');
}

async function status(): Promise<void> {
  if (!existsSync(keyFile)) {
    console.log('needs_configuration: run npm run proxy:setup first');
    process.exitCode = 2;
    return;
  }
  const key = process.env.ANALYSIS_API_KEY || (await readFile(keyFile, 'utf8')).trim();
  const base = process.env.ANALYSIS_BASE_URL || 'http://127.0.0.1:8317/v1';
  try {
    const response = await fetch(`${base.replace(/\/$/, '')}/models`, {
      headers: { Authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(5_000),
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const body = await response.json() as { data?: { id: string }[] };
    const ids = (body.data || []).map(model => model.id);
    const requested = process.env.ANALYSIS_MODEL || 'gpt-6-luna';
    console.log(JSON.stringify({ state: ids.includes(requested) ? 'available' : 'needs_configuration', requestedModel: requested, availableModels: ids }, null, 2));
    if (!ids.includes(requested)) process.exitCode = 2;
  } catch (error) {
    console.log(`unavailable: ${error instanceof Error ? error.message : 'proxy request failed'}`);
    process.exitCode = 2;
  }
}

try {
  if (command === 'setup') await setup();
  else if (command === 'configure') await configure();
  else if (command === 'status') await status();
  else if (command === 'start' || command === 'login') {
    if (!existsSync(binary) || !existsSync(config)) throw new Error('Run npm run proxy:setup first.');
    const args = ['--config', config];
    if (command === 'login') args.push('--codex-device-login', '--no-browser');
    process.exitCode = await run(binary, args);
  } else throw new Error('Usage: codex-proxy.ts setup | configure | start | login | status');
} catch (error) {
  console.error(error instanceof Error ? error.message : 'Proxy command failed');
  process.exitCode = 1;
}
