import { chmod, lstat } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createResidentBot } from './bot.js';

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const envFile = resolve(projectRoot, '.agent-private/resident-bot.env');
const tokenName = 'TELEGRAM_RESIDENT_BOT_TOKEN';

async function main(): Promise<void> {
  const status = await lstat(envFile);
  if (!status.isFile() || status.isSymbolicLink()) throw new Error('Resident bot env file must be a regular, private file.');
  if ((status.mode & 0o077) !== 0) await chmod(envFile, 0o600);
  if ((await lstat(envFile)).mode & 0o077) throw new Error('Resident bot env file permissions must be 0600.');
  process.loadEnvFile(envFile);
  const token = process.env[tokenName]?.trim();
  if (!token) throw new Error(`Set ${tokenName} in .agent-private/resident-bot.env.`);

  const runtime = createResidentBot({ token, automaticProcessing: false });
  const botInfo = await runtime.bot.api.getMe();
  console.info(`Resident Telegram bot ready: @${botInfo.username ?? botInfo.id}`);

  let processing = false;
  let updatesRestored = false;
  const processPending = async (): Promise<void> => {
    if (processing) return;
    processing = true;
    try {
      if (!updatesRestored) {
        await runtime.restoreUpdates();
        updatesRestored = true;
      }
      await runtime.pipeline.processPending();
    } catch {
      console.error('Resident bot processing pass failed; pending work will be retried.');
    } finally { processing = false; }
  };
  void processPending();
  const interval = setInterval(() => { void processPending(); }, 5_000);
  interval.unref();
  await runtime.bot.start({ allowed_updates: ['message', 'callback_query'] });
}

main().catch(error => {
  const message = error instanceof Error ? error.message : String(error);
  console.error(`Resident bot startup failed: ${message}`);
  process.exitCode = 1;
});
