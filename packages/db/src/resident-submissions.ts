import { randomUUID } from 'node:crypto';
import { getActiveDataset } from '../../config/src/index.js';
import { getPool, transaction } from './client.js';

export type ResidentPhase = 'city' | 'projects' | 'composing';
export type ResidentItemKind = 'appeal' | 'document' | 'url';
export type ResidentItemStatus = 'queued' | 'processing' | 'accepted' | 'unrelated' | 'rejected' | 'failed' | 'partial';
export type ResidentSubmissionStatus = 'draft' | 'processing' | 'accepted' | 'partial' | 'rejected' | 'failed' | 'cancelled';
export interface ResidentSession {
  telegramUserId: string; chatId: string; phase: ResidentPhase; cityId: string | null; projectIds: string[];
  projectPage: number; draftSubmissionId: string | null; composeMessageId: number | null;
}
export interface ResidentSubmission {
  id: string; receiptNumber: number; telegramUserId: string; chatId: string; cityId: string; projectId: string;
  projectName: string; status: ResidentSubmissionStatus; receiptMessageId: number | null; submittedAt: string | null;
}
export interface ResidentSubmissionItem {
  id: string; submissionId: string; ordinal: number; kind: ResidentItemKind; status: ResidentItemStatus;
  payload: Record<string, unknown>; materialId: string | null; relevanceJobId: string | null;
  semanticJobId: string | null; reportId: string | null; resultCode: string | null;
}
export interface ResidentMessageInput {
  messageId: number; mediaGroupId: string | null; messageDate: Date; text: string;
  media: { type: 'document' | 'photo'; fileId: string; uniqueId: string; fileName: string | null; contentType: string | null; fileSize: number | null }[];
}
export interface ResidentItemInput { id: string; kind: ResidentItemKind; payload: Record<string, unknown>; status?: ResidentItemStatus; resultCode?: string }

function session(row: Record<string, unknown>): ResidentSession {
  return { telegramUserId: String(row.telegram_user_id), chatId: String(row.chat_id), phase: row.phase as ResidentPhase,
    cityId: row.city_id === null ? null : String(row.city_id), projectIds: Array.isArray(row.project_ids) ? row.project_ids.map(String) : [],
    projectPage: Number(row.project_page), draftSubmissionId: row.draft_submission_id === null ? null : String(row.draft_submission_id),
    composeMessageId: row.compose_message_id === null ? null : Number(row.compose_message_id) };
}
function submission(row: Record<string, unknown>): ResidentSubmission {
  return { id: String(row.id), receiptNumber: Number(row.receipt_number), telegramUserId: String(row.telegram_user_id), chatId: String(row.chat_id),
    cityId: String(row.city_id), projectId: String(row.project_id), projectName: String(row.project_name), status: row.status as ResidentSubmissionStatus,
    receiptMessageId: row.receipt_message_id === null ? null : Number(row.receipt_message_id), submittedAt: row.submitted_at === null ? null : new Date(String(row.submitted_at)).toISOString() };
}
function item(row: Record<string, unknown>): ResidentSubmissionItem {
  return { id: String(row.id), submissionId: String(row.submission_id), ordinal: Number(row.ordinal), kind: row.kind as ResidentItemKind,
    status: row.status as ResidentItemStatus, payload: row.payload as Record<string, unknown>, materialId: row.material_id === null ? null : String(row.material_id),
    relevanceJobId: row.relevance_job_id === null ? null : String(row.relevance_job_id), semanticJobId: row.semantic_job_id === null ? null : String(row.semantic_job_id),
    reportId: row.report_id === null ? null : String(row.report_id), resultCode: row.result_code === null ? null : String(row.result_code) };
}

export async function getResidentSession(telegramUserId: string, chatId: string): Promise<ResidentSession | null> {
  const result = await getPool().query('SELECT * FROM resident_bot_sessions WHERE telegram_user_id=$1 AND chat_id=$2', [telegramUserId, chatId]);
  return result.rows[0] ? session(result.rows[0]) : null;
}

export async function startResidentSession(telegramUserId: string, chatId: string): Promise<void> {
  await transaction(async client => {
    const current = await client.query<{ draft_submission_id: string | null }>(
      'SELECT draft_submission_id FROM resident_bot_sessions WHERE telegram_user_id=$1 AND chat_id=$2 FOR UPDATE',
      [telegramUserId, chatId]);
    const draftId = current.rows[0]?.draft_submission_id;
    if (draftId) {
      await client.query(`UPDATE resident_submissions SET status='cancelled',finished_at=now(),updated_at=now()
        WHERE id=$1 AND status='draft'`, [draftId]);
      await client.query(`UPDATE resident_submission_messages SET message_text='',media='[]'::jsonb WHERE submission_id=$1`, [draftId]);
    }
    await client.query(`INSERT INTO resident_bot_sessions(telegram_user_id,chat_id,phase)
      VALUES($1,$2,'city') ON CONFLICT(telegram_user_id,chat_id) DO UPDATE SET phase='city',city_id=NULL,
      project_ids='[]'::jsonb,project_page=1,draft_submission_id=NULL,compose_message_id=NULL,updated_at=now()`,
    [telegramUserId, chatId]);
  });
}

export async function saveResidentCity(telegramUserId: string, chatId: string, cityId: string): Promise<void> {
  await getPool().query(`INSERT INTO resident_bot_sessions(telegram_user_id,chat_id,phase,city_id)
    VALUES($1,$2,'projects',$3) ON CONFLICT(telegram_user_id,chat_id) DO UPDATE SET phase='projects',city_id=EXCLUDED.city_id,
    project_ids='[]'::jsonb,project_page=1,draft_submission_id=NULL,compose_message_id=NULL,updated_at=now()`, [telegramUserId, chatId, cityId]);
}

export async function saveResidentProjectPage(telegramUserId: string, chatId: string, page: number, projectIds: string[]): Promise<void> {
  await getPool().query(`UPDATE resident_bot_sessions SET phase='projects',project_page=$3,project_ids=$4::jsonb,updated_at=now()
    WHERE telegram_user_id=$1 AND chat_id=$2 AND city_id IS NOT NULL`, [telegramUserId, chatId, page, JSON.stringify(projectIds)]);
}

export async function chooseResidentProject(input: { telegramUserId: string; chatId: string; index: number; makeId?: () => string }): Promise<ResidentSubmission | null> {
  return transaction(async client => {
    const row = await client.query('SELECT * FROM resident_bot_sessions WHERE telegram_user_id=$1 AND chat_id=$2 FOR UPDATE', [input.telegramUserId, input.chatId]);
    if (!row.rows[0]) return null;
    const current = session(row.rows[0]);
    const projectId = current.projectIds[input.index];
    if (!projectId || current.phase !== 'projects' || !current.cityId) return null;
    const existingDraftId = current.draftSubmissionId;
    if (existingDraftId) await client.query(`UPDATE resident_submissions SET status='cancelled',finished_at=now(),updated_at=now()
      WHERE id=$1 AND telegram_user_id=$2 AND chat_id=$3 AND status='draft'`, [existingDraftId, input.telegramUserId, input.chatId]);
    const id = input.makeId?.() ?? randomUUID();
    const inserted = await client.query(`INSERT INTO resident_submissions(id,dataset,telegram_user_id,chat_id,city_id,project_id,project_name,status)
      SELECT $1,$2,$3,$4,$5,p.id,p.name,'draft' FROM projects p WHERE p.id=$6 AND p.city_id=$5 AND p.dataset=$2
      AND p.identity_status='confirmed' AND p.redirected_to IS NULL AND p.payload->>'archivedAt' IS NULL RETURNING *`,
    [id, getActiveDataset(), input.telegramUserId, input.chatId, current.cityId, projectId]);
    if (!inserted.rows[0]) return null;
    await client.query(`UPDATE resident_bot_sessions SET phase='composing',draft_submission_id=$3,compose_message_id=NULL,updated_at=now()
      WHERE telegram_user_id=$1 AND chat_id=$2`, [input.telegramUserId, input.chatId, id]);
    return submission(inserted.rows[0]);
  });
}

export async function setResidentComposerMessage(telegramUserId: string, chatId: string, messageId: number): Promise<void> {
  await getPool().query(`UPDATE resident_bot_sessions SET compose_message_id=$3,updated_at=now()
    WHERE telegram_user_id=$1 AND chat_id=$2 AND phase='composing'`, [telegramUserId, chatId, messageId]);
}

export async function appendResidentMessage(input: { telegramUserId: string; chatId: string; message: ResidentMessageInput }): Promise<boolean> {
  return transaction(async client => {
    const current = await client.query<{ draft_submission_id: string | null }>(`SELECT draft_submission_id FROM resident_bot_sessions
      WHERE telegram_user_id=$1 AND chat_id=$2 AND phase='composing' FOR UPDATE`, [input.telegramUserId, input.chatId]);
    const submissionId = current.rows[0]?.draft_submission_id;
    if (!submissionId) return false;
    const inserted = await client.query(`INSERT INTO resident_submission_messages(chat_id,message_id,telegram_user_id,submission_id,media_group_id,message_date,message_text,media)
      SELECT $1,$2,$3,$4,$5,$6,$7,$8::jsonb WHERE EXISTS(SELECT 1 FROM resident_submissions WHERE id=$4 AND status='draft')
      ON CONFLICT(chat_id,message_id) DO NOTHING RETURNING message_id`,
    [input.chatId, input.message.messageId, input.telegramUserId, submissionId, input.message.mediaGroupId,
      input.message.messageDate, input.message.text, JSON.stringify(input.message.media)]);
    return (inserted.rowCount ?? 0) > 0;
  });
}

export async function getResidentDraft(telegramUserId: string, chatId: string): Promise<{ submission: ResidentSubmission; messages: ResidentMessageInput[]; composeMessageId: number | null } | null> {
  const sess = await getResidentSession(telegramUserId, chatId);
  if (!sess?.draftSubmissionId) return null;
  const [sub, messages] = await Promise.all([
    getPool().query('SELECT * FROM resident_submissions WHERE id=$1 AND telegram_user_id=$2 AND chat_id=$3 AND status=\'draft\'', [sess.draftSubmissionId, telegramUserId, chatId]),
    getPool().query('SELECT message_id,media_group_id,message_date,message_text,media FROM resident_submission_messages WHERE submission_id=$1 ORDER BY message_id', [sess.draftSubmissionId]),
  ]);
  if (!sub.rows[0]) return null;
  return { submission: submission(sub.rows[0]), composeMessageId: sess.composeMessageId, messages: messages.rows.map(row => ({
    messageId: Number(row.message_id), mediaGroupId: row.media_group_id === null ? null : String(row.media_group_id),
    messageDate: new Date(String(row.message_date)), text: String(row.message_text), media: row.media as ResidentMessageInput['media'],
  })) };
}

export async function submitResidentDraft(input: { telegramUserId: string; chatId: string; receiptMessageId: number; items: ResidentItemInput[] }): Promise<ResidentSubmission | null> {
  return transaction(async client => {
    const sessionRow = await client.query<{ draft_submission_id: string | null }>(`SELECT draft_submission_id FROM resident_bot_sessions
      WHERE telegram_user_id=$1 AND chat_id=$2 FOR UPDATE`, [input.telegramUserId, input.chatId]);
    const submissionId = sessionRow.rows[0]?.draft_submission_id;
    if (!submissionId || !input.items.length) return null;
    const locked = await client.query(`SELECT * FROM resident_submissions WHERE id=$1 AND telegram_user_id=$2 AND chat_id=$3 AND status='draft' FOR UPDATE`,
      [submissionId, input.telegramUserId, input.chatId]);
    if (!locked.rows[0]) return null;
    const count = await client.query<{ count: string }>(`SELECT count(*) FROM resident_submissions WHERE telegram_user_id=$1 AND submitted_at>now()-interval '24 hours'`, [input.telegramUserId]);
    if (Number(count.rows[0]!.count) >= 5) throw new Error('RESIDENT_SUBMISSION_LIMIT');
    const total = input.items.length;
    if (total > 20) throw new Error('RESIDENT_ITEM_LIMIT');
    for (const [index, value] of input.items.entries()) {
      await client.query(`INSERT INTO resident_submission_items(id,submission_id,ordinal,kind,status,payload,result_code)
        VALUES($1,$2,$3,$4,$5,$6::jsonb,$7)`, [value.id, submissionId, index + 1, value.kind,
        value.status ?? 'queued', JSON.stringify(value.payload), value.resultCode ?? null]);
    }
    const changed = await client.query(`UPDATE resident_submissions SET status='processing',receipt_message_id=$4,submitted_at=now(),updated_at=now()
      WHERE id=$1 AND telegram_user_id=$2 AND chat_id=$3 RETURNING *`, [submissionId, input.telegramUserId, input.chatId, input.receiptMessageId]);
    await client.query(`UPDATE resident_submission_messages SET message_text='',media='[]'::jsonb WHERE submission_id=$1`, [submissionId]);
    await client.query(`UPDATE resident_bot_sessions SET phase='city',draft_submission_id=NULL,compose_message_id=NULL,project_ids='[]'::jsonb,updated_at=now()
      WHERE telegram_user_id=$1 AND chat_id=$2`, [input.telegramUserId, input.chatId]);
    return submission(changed.rows[0]!);
  });
}

export async function cancelResidentDraft(telegramUserId: string, chatId: string): Promise<boolean> {
  return transaction(async client => {
    const current = await client.query<{ draft_submission_id: string | null }>('SELECT draft_submission_id FROM resident_bot_sessions WHERE telegram_user_id=$1 AND chat_id=$2 FOR UPDATE', [telegramUserId, chatId]);
    const id = current.rows[0]?.draft_submission_id;
    if (!id) return false;
    const changed = await client.query(`UPDATE resident_submissions SET status='cancelled',finished_at=now(),updated_at=now()
      WHERE id=$1 AND telegram_user_id=$2 AND chat_id=$3 AND status='draft' RETURNING id`, [id, telegramUserId, chatId]);
    await client.query(`UPDATE resident_submission_messages SET message_text='',media='[]'::jsonb WHERE submission_id=$1`, [id]);
    await client.query(`UPDATE resident_bot_sessions SET phase='city',draft_submission_id=NULL,compose_message_id=NULL,updated_at=now() WHERE telegram_user_id=$1 AND chat_id=$2`, [telegramUserId, chatId]);
    return (changed.rowCount ?? 0) > 0;
  });
}

export async function getResidentSubmissionForUser(id: string, telegramUserId: string, chatId: string): Promise<ResidentSubmission | null> {
  const result = await getPool().query('SELECT * FROM resident_submissions WHERE id=$1 AND telegram_user_id=$2 AND chat_id=$3', [id, telegramUserId, chatId]);
  return result.rows[0] ? submission(result.rows[0]) : null;
}

export async function listResidentProcessing(): Promise<ResidentSubmission[]> {
  const result = await getPool().query(`SELECT * FROM resident_submissions WHERE dataset=$1 AND status='processing' ORDER BY submitted_at`, [getActiveDataset()]);
  return result.rows.map(submission);
}
export async function listResidentReceiptsPending(): Promise<ResidentSubmission[]> {
  const result = await getPool().query(`SELECT * FROM resident_submissions WHERE dataset=$1 AND receipt_delivery='pending'
    AND receipt_message_id IS NOT NULL ORDER BY submitted_at LIMIT 100`, [getActiveDataset()]);
  return result.rows.map(submission);
}
export async function markResidentReceiptDelivered(id: string): Promise<void> {
  await getPool().query(`UPDATE resident_submissions SET receipt_delivery='delivered',updated_at=now() WHERE id=$1`, [id]);
}


export async function listResidentItems(submissionId: string): Promise<ResidentSubmissionItem[]> {
  const result = await getPool().query('SELECT * FROM resident_submission_items WHERE submission_id=$1 ORDER BY ordinal', [submissionId]);
  return result.rows.map(item);
}

export async function updateResidentItem(id: string, update: Partial<Pick<ResidentSubmissionItem, 'status'|'materialId'|'relevanceJobId'|'semanticJobId'|'reportId'|'resultCode'>>): Promise<void> {
  const columns: string[] = []; const values: unknown[] = [id];
  const add = (column: string, value: unknown) => { values.push(value); columns.push(`${column}=$${values.length}`); };
  if (update.status !== undefined) add('status', update.status);
  if (update.materialId !== undefined) add('material_id', update.materialId);
  if (update.relevanceJobId !== undefined) add('relevance_job_id', update.relevanceJobId);
  if (update.semanticJobId !== undefined) add('semantic_job_id', update.semanticJobId);
  if (update.reportId !== undefined) add('report_id', update.reportId);
  if (update.resultCode !== undefined) add('result_code', update.resultCode);
  if (!columns.length) return;
  columns.push('updated_at=now()');
  await getPool().query(`UPDATE resident_submission_items SET ${columns.join(',')} WHERE id=$1`, values);
}

export async function redactResidentItemPayload(id: string): Promise<void> {
  await getPool().query(`UPDATE resident_submission_items
    SET payload=payload - 'text' - 'url' - 'fileId' - 'fileName' - 'contentType' - 'fileSize',updated_at=now()
    WHERE id=$1`, [id]);
}

export async function finishResidentSubmission(id: string): Promise<{ submission: ResidentSubmission; counts: Record<ResidentItemStatus, number> } | null> {
  return transaction(async client => {
    const result = await client.query('SELECT * FROM resident_submissions WHERE id=$1 AND status=\'processing\' FOR UPDATE', [id]);
    if (!result.rows[0]) return null;
    const countsResult = await client.query<{ status: ResidentItemStatus; count: string }>('SELECT status,count(*)::text FROM resident_submission_items WHERE submission_id=$1 GROUP BY status', [id]);
    const counts: Record<ResidentItemStatus, number> = { queued: 0, processing: 0, accepted: 0, unrelated: 0, rejected: 0, failed: 0, partial: 0 };
    for (const row of countsResult.rows) counts[row.status] = Number(row.count);
    if (counts.queued + counts.processing) return null;
    const total = Object.values(counts).reduce((a, b) => a + b, 0);
    const status: ResidentSubmissionStatus = counts.accepted === total ? 'accepted'
      : counts.accepted ? 'partial' : counts.partial ? 'partial' : counts.failed ? 'failed'
      : 'rejected';
    const updated = await client.query(`UPDATE resident_submissions SET status=$2,finished_at=now(),receipt_delivery='pending',updated_at=now()
      WHERE id=$1 RETURNING *`, [id, status]);
    return { submission: submission(updated.rows[0]!), counts };
  });
}

export async function storeResidentUpdate(updateId: number, payload: unknown): Promise<boolean> {
  const result = await getPool().query(`INSERT INTO resident_bot_updates(update_id,dataset,status,update_payload)
    VALUES($1,$2,'processing',$3::jsonb) ON CONFLICT(update_id) DO NOTHING RETURNING update_id`, [updateId, getActiveDataset(), JSON.stringify(payload)]);
  return (result.rowCount ?? 0) > 0;
}
export async function claimPendingResidentUpdate(updateId: number): Promise<boolean> {
  const result = await getPool().query(`UPDATE resident_bot_updates SET status='processing',updated_at=now()
    WHERE update_id=$1 AND dataset=$2 AND status='pending' RETURNING update_id`, [updateId, getActiveDataset()]);
  return (result.rowCount ?? 0) > 0;
}
export async function finishResidentUpdate(updateId: number, failed = false): Promise<void> {
  await getPool().query(`UPDATE resident_bot_updates SET status=$2,update_payload=CASE WHEN $2='processed' THEN NULL ELSE update_payload END,updated_at=now()
    WHERE update_id=$1 AND dataset=$3`, [updateId, failed ? 'pending' : 'processed', getActiveDataset()]);
}
export async function listPendingResidentUpdates(): Promise<{ updateId: number; payload: unknown }[]> {
  const result = await getPool().query<{ update_id: string; update_payload: unknown }>(`SELECT update_id,update_payload FROM resident_bot_updates
    WHERE dataset=$1 AND status='pending' AND update_payload IS NOT NULL ORDER BY update_id LIMIT 100`, [getActiveDataset()]);
  return result.rows.map(row => ({ updateId: Number(row.update_id), payload: row.update_payload }));
}
export async function makeStaleResidentUpdatesPending(): Promise<void> {
  await getPool().query(`UPDATE resident_bot_updates SET status='pending',updated_at=now()
    WHERE dataset=$1 AND status='processing'`, [getActiveDataset()]);
}
