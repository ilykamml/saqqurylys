import { existsSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { resolve } from 'node:path';

const mode = process.argv[2];
if (mode !== 'dev' && mode !== 'start') throw new Error('Use web.mjs dev or start');
if (existsSync('.env')) process.loadEnvFile('.env');
const args = [resolve('node_modules/next/dist/bin/next'), mode, 'apps/web'];
if (mode === 'dev') args.push('--webpack');
args.push('--hostname', '127.0.0.1', ...process.argv.slice(3));
// Next restarts its dev worker via NODE_OPTIONS, which cannot carry --env-file flags.
const child = spawn(process.execPath, args, {
  stdio: 'inherit', env: { ...process.env, NEXT_TELEMETRY_DISABLED: '1' },
});
process.once('SIGINT', () => child.kill('SIGINT'));
process.once('SIGTERM', () => child.kill('SIGTERM'));
child.once('error', error => { console.error(error.message); process.exitCode = 1; });
child.once('exit', code => { process.exitCode = code ?? 1; });
