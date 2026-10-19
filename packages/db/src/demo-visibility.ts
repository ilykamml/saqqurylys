import { getPool } from './client.js';

export async function getDemoVisibility(): Promise<boolean> {
  const result = await getPool().query<{ value: boolean }>("SELECT value = 'true'::jsonb AS value FROM app_settings WHERE key='demo_visible'");
  return result.rows[0]?.value ?? true;
}

export async function setDemoVisibility(visible: boolean): Promise<void> {
  await getPool().query("INSERT INTO app_settings(key,value,updated_at) VALUES('demo_visible',$1::jsonb,now()) ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value,updated_at=now()", [JSON.stringify(visible)]);
}
