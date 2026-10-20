import { getActiveDataset } from '../../../packages/config/src/index.js';
import type { Actor, Material } from '../../../packages/domain/src/index.js';
import { addMaterial, cancelJob, getCatalog, getRegions, linkMaterial } from '../../../packages/db/src/service.js';
import {
  finishResidentSubmission, listResidentItems, listResidentProcessing, listResidentReceiptsPending, markResidentReceiptDelivered,
  redactResidentItemPayload, updateResidentItem, type ResidentSubmission, type ResidentSubmissionItem,
} from '../../../packages/db/src/index.js';
import { getPool as dbPool } from '../../../packages/db/src/client.js';
import { createJobInState, dispatchPendingJobs } from '../../../packages/db/src/queue.js';
import { readState, mutateState, type StoreState } from '../../../packages/db/src/state.js';
import { validatePublicUrl } from '../../../packages/connectors/src/http.js';
import { projectTarget } from '../../collector/src/targets.js';
import { residentFileLimit } from './content.js';
import { cityAliases, rankMaterialSemantics } from '../../../packages/connectors/src/entity-match.js';

const SERVICE_ACTOR: Actor = { id: 'resident-telegram-service', role: 'analyst' };
const MATERIAL_REASON = 'Сохранено как отдельный оригинал закрытой заявки жителя Telegram; связь с ЖК предварительная.';
const LINK_REASON = 'Житель выбрал этот ЖК; обычная проверка подтвердила только тематическую принадлежность, не истинность утверждений.';
const TERMINAL_JOB_STATES = new Set(['failed', 'cancelled', 'needs_configuration', 'needs_user_action']);

export interface ResidentReceiptApi {
  editMessageText(chatId: string | number, messageId: number, text: string, extra?: Record<string, unknown>): Promise<unknown>;
}
export type ResidentFileDownloader = (fileId: string, maximumBytes: number) => Promise<Uint8Array>;
interface ResidentRelevanceDecision { status?: unknown; subject?: unknown }
interface ResidentMaterialInfo {
  record: StoreState['records'][number] | undefined;
  version: Material['versions'][number] | undefined;
  sourceVersion: StoreState['sourceVersions'][number] | undefined;
}

function value(payload: Record<string, unknown>, key: string): string | null {
  const field = payload[key];
  return typeof field === 'string' ? field : null;
}
const isRecord = (field: unknown): field is Record<string, unknown> => !!field && typeof field === 'object' && !Array.isArray(field);
function projectNameOnly(items: { id: string; name: string }[]): { id: string; name: string }[] {
  return items.map(item => ({ id: item.id, name: item.name }));
}
function itemStatus(item: ResidentSubmissionItem, status: ResidentSubmissionItem['status'], resultCode: string,
  extra: Partial<Pick<ResidentSubmissionItem, 'materialId' | 'relevanceJobId' | 'semanticJobId' | 'reportId'>> = {}): Promise<void> {
  return updateResidentItem(item.id, { status, resultCode, ...extra });
}
function existingMaterialInfo(material: Material, state: StoreState): ResidentMaterialInfo {
  const record = state.records.find(row => row.materialId === material.id);
  const version = material.versions.find(row => row.id === material.currentVersionId);
  const sourceVersion = version ? state.sourceVersions.find(row => row.id === version.sourceVersionId) : undefined;
  return { record, version, sourceVersion };
}
function reportCurrent(material: Material, sourceVersionId: string): boolean {
  const report = material.report.report;
  return material.report.status === 'ready' && !!report && report.inputVersionIds.includes(sourceVersionId);
}
function relevanceDecision(material: Material): ResidentRelevanceDecision | null {
  const relevance = material.metadata.residentRelevance ?? material.metadata.materialRelevance;
  if (typeof relevance !== 'object' || relevance === null || !('decision' in relevance)) return null;
  const decision = relevance.decision;
  return typeof decision === 'object' && decision !== null ? decision as ResidentRelevanceDecision : null;
}
function decisionForTarget(decision: ResidentRelevanceDecision, projectId: string): boolean {
  const subject = decision.subject;
  return typeof subject === 'object' && subject !== null && 'type' in subject && subject.type === 'project'
    && 'id' in subject && subject.id === projectId;
}
function activeJob(state: StoreState, id: string | null) {
  return id ? state.jobs.find(job => job.id === id) : undefined;
}
function isMessageNotModified(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /message is not modified/iu.test(message);
}
export function residentReceiptText(submission: ResidentSubmission, items?: ResidentSubmissionItem[]): string {
  if (submission.status === 'processing') return `Заявка №${submission.receiptNumber} отправлена в обработку.\nЖК: ${submission.projectName}\nМатериалы и их принадлежность проверяются отдельно.`;
  const counts = new Map<string, number>();
  for (const item of items ?? []) counts.set(item.status, (counts.get(item.status) ?? 0) + 1);
  const accepted = counts.get('accepted') ?? 0;
  const unrelated = counts.get('unrelated') ?? 0;
  const rejected = counts.get('rejected') ?? 0;
  const failed = counts.get('failed') ?? 0;
  const partial = counts.get('partial') ?? 0;
  const summary: string[] = [];
  if (accepted) summary.push(`Принято материалов: ${accepted}.`);
  if (unrelated) summary.push(`Не относятся к выбранному ЖК: ${unrelated}.`);
  if (rejected) summary.push(`Отклонено материалов: ${rejected}.`);
  if (failed) summary.push(`Не удалось обработать материалов: ${failed}.`);
  if (partial) {
    const relevanceUnconfirmed = items?.filter(item => item.status === 'partial' && item.resultCode === 'RELEVANCE_UNCONFIRMED').length ?? 0;
    const materialForm = partial % 10 === 1 && partial % 100 !== 11 ? 'материала'
      : partial % 10 >= 2 && partial % 10 <= 4 && (partial % 100 < 12 || partial % 100 > 14) ? 'материала' : 'материалов';
    if (relevanceUnconfirmed === partial) {
      summary.push('Оригинал обращения сохранён. Связь материала с выбранным ЖК не подтверждена, поэтому подробный разбор не запускался.');
      summary.push('Что именно в этом ЖК нужно проверить? Уточните конкретную проблему или событие; если знаете, укажите дом или корпус и дату либо источник. Дополнение можно отправить новой заявкой через /start.');
    } else {
      summary.push(`Проверка не завершена для ${partial} ${materialForm}; эти материалы не включены в число принятых.`);
    }
  }
  if (!summary.length) summary.push('Материалы не обработаны.');
  const state = submission.status === 'accepted' ? 'Обработка заявки завершена.'
    : submission.status === 'partial' ? 'Обработка заявки завершена не полностью.'
      : submission.status === 'rejected' ? 'Материалы не прошли проверку.' : 'Обработку завершить не удалось.';
  return `${state}\nЗаявка №${submission.receiptNumber}\nЖК: ${submission.projectName}\n${summary.join('\n')}`;
}

export class ResidentSubmissionPipeline {
  constructor(private readonly api: ResidentReceiptApi, private readonly downloadFile: ResidentFileDownloader) {}

  async projectPage(cityId: string, page: number) {
    const result = await getCatalog({ cityId, page, pageSize: 8, sort: 'updated_desc' });
    return { items: projectNameOnly(result.items), total: result.total, page: result.page, pageSize: result.pageSize };
  }

  async processPending(): Promise<void> {
    for (const submission of await listResidentProcessing()) await this.processSubmission(submission);
    await this.deliverReceipts();
  }

  async deliverReceipts(): Promise<void> {
    for (const submission of await listResidentReceiptsPending()) {
      if (submission.receiptMessageId === null) continue;
      const items = await listResidentItems(submission.id);
      try {
        await this.api.editMessageText(submission.chatId, submission.receiptMessageId,
          residentReceiptText(submission, submission.status === 'processing' ? undefined : items), { reply_markup: { inline_keyboard: [] } });
        await markResidentReceiptDelivered(submission.id);
      } catch (error) {
        if (isMessageNotModified(error)) await markResidentReceiptDelivered(submission.id);
      }
    }
  }

  private async processSubmission(submission: ResidentSubmission): Promise<void> {
    const items = await listResidentItems(submission.id);
    for (const item of items) {
      if (!['queued', 'processing'].includes(item.status)) continue;
      try {
        await this.processItem(submission, item);
      } catch (error) {
        const code = error instanceof Error && error.message === 'RESIDENT_FILE_TOO_LARGE' ? 'FILE_TOO_LARGE'
          : error instanceof Error && error.message === 'RESIDENT_URL_NOT_ALLOWED' ? 'URL_NOT_ALLOWED' : 'PROCESSING_FAILED';
        await itemStatus(item, item.materialId ? 'partial' : 'failed', code, { materialId: item.materialId ?? undefined });
        await redactResidentItemPayload(item.id);
      }
    }
    const completed = await finishResidentSubmission(submission.id);
    if (completed) await this.deliverReceipts();
  }

  private async processItem(submission: ResidentSubmission, item: ResidentSubmissionItem): Promise<void> {
    if (item.status === 'queued') await updateResidentItem(item.id, { status: 'processing' });
    const materialId = item.materialId ?? await findMaterialByResidentItemId(item.id);
    const material = materialId ? await loadMaterial(materialId) : await this.createMaterial(submission, item);
    await updateResidentItem(item.id, { materialId: material.id, status: 'processing' });
    await redactResidentItemPayload(item.id);
    const targetState = await readState({ collectionSubject: { type: 'project', id: submission.projectId } });
    const project = targetState.projects.find(value => value.id === submission.projectId);
    if (!project || project.archivedAt || project.redirectedTo) {
      await itemStatus(item, 'partial', 'PROJECT_UNAVAILABLE', { materialId: material.id });
      return;
    }
    const target = projectTarget(project, targetState.companies);
    let state = await readState({ materialIds: [material.id], pendingJobs: true });
    let current = state.materials.find(value => value.id === material.id);
    if (!current) throw new Error('RESIDENT_MATERIAL_MISSING');
    let info = existingMaterialInfo(current, state);
    if (!info.record) throw new Error('RESIDENT_SOURCE_RECORD_MISSING');
    if (!info.version || !info.sourceVersion) {
      if (item.kind !== 'url') throw new Error('RESIDENT_SOURCE_VERSION_MISSING');
      const fetch = await this.ensureResidentJobs(submission, item, current, info, target);
      await dispatchPendingJobs();
      state = await readState({ materialIds: [material.id], pendingJobs: true });
      current = state.materials.find(value => value.id === material.id);
      if (!current) throw new Error('RESIDENT_MATERIAL_MISSING');
      info = existingMaterialInfo(current, state);
      if (!info.version || !info.sourceVersion) {
        const fetchJob = activeJob(state, fetch.relevanceJobId);
        if (fetchJob && (TERMINAL_JOB_STATES.has(fetchJob.status) || fetchJob.status === 'completed')) {
          await itemStatus(item, 'partial', 'URL_FETCH_FAILED', { materialId: material.id, relevanceJobId: fetchJob.id });
        } else await updateResidentItem(item.id, { status: 'processing', materialId: material.id,
          relevanceJobId: fetch.relevanceJobId });
        return;
      }
    }
    const jobs = await this.ensureResidentJobs(submission, item, current, info, target);
    await dispatchPendingJobs();
    const refreshed = await readState({ materialIds: [material.id], pendingJobs: true });
    const latest = refreshed.materials.find(value => value.id === material.id);
    if (!latest || !info.sourceVersion) throw new Error('RESIDENT_SOURCE_VERSION_MISSING');
    const sourceVersionId = info.sourceVersion.id;
    const semanticJob = refreshed.jobs.find(job => job.id === jobs.semanticJobId)
      ?? refreshed.jobs.find(job => job.kind === 'extract' && job.subject?.type === 'material' && job.subject.id === material.id
        && job.inputVersionIds.includes(sourceVersionId) && job.idempotencyKey.startsWith(`material-semantic-${material.id}-`));
    const decision = relevanceDecision(latest);
    const status = decision?.status;
    if (status === 'unrelated') {
      await itemStatus(item, 'unrelated', 'PROJECT_RELEVANCE_REJECTED', { materialId: material.id,
        relevanceJobId: jobs.relevanceJobId, semanticJobId: semanticJob?.id ?? jobs.semanticJobId });
      return;
    }
    if (status !== 'matched' || !decision || !decisionForTarget(decision, submission.projectId)) {
      const relevanceJob = activeJob(refreshed, jobs.relevanceJobId) ?? semanticJob;
      if (semanticJob && TERMINAL_JOB_STATES.has(semanticJob.status)
        || relevanceJob && TERMINAL_JOB_STATES.has(relevanceJob.status)) {
        await itemStatus(item, 'partial', 'RELEVANCE_UNCONFIRMED', { materialId: material.id,
          relevanceJobId: jobs.relevanceJobId, semanticJobId: semanticJob?.id ?? jobs.semanticJobId });
      } else await updateResidentItem(item.id, { status: 'processing', materialId: material.id,
        relevanceJobId: jobs.relevanceJobId, semanticJobId: semanticJob?.id ?? jobs.semanticJobId });
      return;
    }
    if (!semanticJob || semanticJob.status !== 'completed' || semanticJob.stage !== 'material_semantics_complete') {
      if (semanticJob && TERMINAL_JOB_STATES.has(semanticJob.status)) {
        await itemStatus(item, 'partial', 'SEMANTIC_REVIEW_INCOMPLETE', { materialId: material.id,
          relevanceJobId: jobs.relevanceJobId, semanticJobId: semanticJob.id });
      } else await updateResidentItem(item.id, { status: 'processing', materialId: material.id,
        relevanceJobId: jobs.relevanceJobId, semanticJobId: semanticJob?.id ?? jobs.semanticJobId });
      return;
    }
    if (latest.links.some(link => link.confirmed && link.subject.type === 'project')) {
      await itemStatus(item, 'partial', 'UNEXPECTED_CONFIRMED_LINK', { materialId: material.id, semanticJobId: semanticJob.id });
      return;
    }
    let link = latest.links.find(candidate => candidate.subject.type === 'project' && candidate.subject.id === submission.projectId);
    if (!link) {
      const linked = await linkMaterial(SERVICE_ACTOR, { materialId: material.id,
        subject: { type: 'project', id: submission.projectId }, confirmed: false,
        basis: 'Resident submission: user-selected project; ordinary quick relevance matched. This does not verify the assertion.',
        reason: LINK_REASON });
      link = linked.links.find(candidate => candidate.subject.type === 'project' && candidate.subject.id === submission.projectId);
    }
    if (!link || link.confirmed) {
      await itemStatus(item, 'partial', 'RESIDENT_LINK_NOT_UNCONFIRMED', { materialId: material.id, semanticJobId: semanticJob.id });
      return;
    }
    const analysisState = await readState({ materialIds: [material.id], pendingJobs: true });
    const analyzed = analysisState.materials.find(value => value.id === material.id)!;
    if (reportCurrent(analyzed, sourceVersionId)) {
      await itemStatus(item, 'accepted', 'RELEVANT_ANALYSIS_SAVED', { materialId: material.id,
        relevanceJobId: jobs.relevanceJobId, semanticJobId: semanticJob.id, reportId: analyzed.report.report!.id });
      return;
    }
    const analysisJob = analysisState.jobs.filter(job => job.kind === 'analysis' && job.subject?.type === 'material'
      && job.subject.id === material.id && job.inputVersionIds.includes(sourceVersionId))
      .sort((left, right) => right.createdAt.localeCompare(left.createdAt))[0];
    if (analysisJob && (TERMINAL_JOB_STATES.has(analysisJob.status) || analysisJob.status === 'completed')
      || !analysisJob && ['failed', 'needs_configuration'].includes(analyzed.report.status)) {
      await itemStatus(item, 'partial', 'ANALYSIS_INCOMPLETE', { materialId: material.id, semanticJobId: semanticJob.id });
    } else await updateResidentItem(item.id, { status: 'processing', materialId: material.id,
      relevanceJobId: jobs.relevanceJobId, semanticJobId: semanticJob.id });
  }

  private async createMaterial(submission: ResidentSubmission, item: ResidentSubmissionItem): Promise<Material> {
    const metadata = { residentOrigin: 'telegram', residentSubmission: true, residentSubmissionId: submission.id,
      residentSubmissionItemId: item.id, residentTargetProjectId: submission.projectId,
      residentAssertion: item.kind === 'appeal' ? 'submitter_reported_unverified' : undefined,
      residentReport: item.kind === 'appeal' };
    if (item.kind === 'appeal') {
      const text = value(item.payload, 'text');
      if (!text?.trim()) throw new Error('RESIDENT_ASSERTION_EMPTY');
      return addMaterial(SERVICE_ACTOR, { title: `Обращение жителя №${submission.receiptNumber}, материал ${item.ordinal}`,
        kind: 'observation', text, sourceId: 'document-import', rights: 'restricted', author: 'Автор — житель Telegram',
        metadata, reason: MATERIAL_REASON });
    }
    if (item.kind === 'url') {
      const raw = value(item.payload, 'url');
      if (!raw) throw new Error('RESIDENT_URL_NOT_ALLOWED');
      let url: string;
      try { url = validatePublicUrl(raw, undefined, 2048).href; } catch { throw new Error('RESIDENT_URL_NOT_ALLOWED'); }
      return addMaterial(SERVICE_ACTOR, { title: `Материал по ссылке к заявке №${submission.receiptNumber}, часть ${item.ordinal}`,
        kind: 'document', url, sourceId: 'document-import', rights: 'restricted', metadata, reason: MATERIAL_REASON });
    }
    const fileId = value(item.payload, 'fileId');
    if (!fileId) throw new Error('RESIDENT_FILE_MISSING');
    const fileSize = item.payload.fileSize;
    if (typeof fileSize === 'number' && fileSize > residentFileLimit) throw new Error('RESIDENT_FILE_TOO_LARGE');
    const bytes = await this.downloadFile(fileId, residentFileLimit);
    if (!bytes.length || bytes.byteLength > residentFileLimit) throw new Error('RESIDENT_FILE_TOO_LARGE');
    const contentType = value(item.payload, 'contentType') || 'application/octet-stream';
    const filename = value(item.payload, 'fileName') || `telegram-${submission.id}-${item.ordinal}`;
    return addMaterial(SERVICE_ACTOR, { title: `Документ к заявке №${submission.receiptNumber}, часть ${item.ordinal}`,
      kind: 'document', bytes, contentType, filename, sourceId: 'document-import', rights: 'restricted', metadata, reason: MATERIAL_REASON });
  }

  private async ensureResidentJobs(submission: ResidentSubmission, item: ResidentSubmissionItem, material: Material,
    info: ReturnType<typeof existingMaterialInfo>, target: ReturnType<typeof projectTarget>): Promise<{ relevanceJobId: string | null; semanticJobId: string | null }> {
    const extra = { residentSubmission: true, residentReport: item.kind === 'appeal',
      residentSubmissionId: submission.id, residentSubmissionItemId: item.id };
    const state = await readState({ materialIds: [material.id], pendingJobs: true });
    if (item.kind === 'url' && !info.sourceVersion) {
      const fetchJob = state.jobs.find(job => job.kind === 'fetch' && job.subject?.type === 'material' && job.subject.id === material.id
        && job.idempotencyKey.startsWith('import-url-'));
      if (!fetchJob) throw new Error('RESIDENT_FETCH_JOB_MISSING');
      await mutateState(current => {
        const job = current.jobs.find(value => value.id === fetchJob.id);
        if (!job || !['queued', 'waiting'].includes(job.status)) return;
        const record = isRecord(job.payload.record) ? job.payload.record : {};
        const recordData = isRecord(record.data) ? record.data : {};
        job.regionId = submission.cityId;
        job.payload = { ...job.payload, ...extra, manual: true, recordId: info.record?.id, target,
          record: { ...record, kind: 'document', data: { ...recordData, target } } };
      }, { scope: { jobIds: [fetchJob.id] } });
      await updateResidentItem(item.id, { relevanceJobId: fetchJob.id });
      return { relevanceJobId: fetchJob.id, semanticJobId: null };
    }
    if (!info.sourceVersion) throw new Error('RESIDENT_SOURCE_VERSION_MISSING');
    const semanticKey = `resident-material-semantic-${item.id}-${info.sourceVersion.id}`;
    const existingSemantic = state.jobs.find(job => job.idempotencyKey === semanticKey);
    if (existingSemantic) {
      await updateResidentItem(item.id, { relevanceJobId: existingSemantic.id, semanticJobId: existingSemantic.id });
      return { relevanceJobId: existingSemantic.id, semanticJobId: existingSemantic.id };
    }
    if (item.kind === 'url') {
      const semantic = state.jobs.find(job => job.kind === 'extract' && job.subject?.type === 'material' && job.subject.id === material.id
        && job.inputVersionIds.includes(info.sourceVersion!.id) && job.payload.purpose === 'material_semantics'
        && job.payload.residentSubmissionItemId === item.id);
      if (semantic) {
        await updateResidentItem(item.id, { relevanceJobId: semantic.id, semanticJobId: semantic.id });
        return { relevanceJobId: semantic.id, semanticJobId: semantic.id };
      }
    }
    for (const job of state.jobs.filter(value => value.subject?.type === 'material' && value.subject.id === material.id
      && value.inputVersionIds.includes(info.sourceVersion!.id) && value.kind === 'analysis'
      && !['completed', 'cancelled'].includes(value.status))) {
      await cancelJob(SERVICE_ACTOR, { id: job.id, reason: 'Жительская заявка обрабатывается после отдельной проверки принадлежности.' });
    }
    for (const job of state.jobs.filter(value => value.kind === 'extract' && value.subject?.type === 'material' && value.subject.id === material.id
      && value.inputVersionIds.includes(info.sourceVersion!.id) && value.payload.purpose !== 'material_semantics'
      && !['completed', 'cancelled'].includes(value.status))) {
      await cancelJob(SERVICE_ACTOR, { id: job.id, reason: 'Заменено обычное задание смысловой проверкой материала жителя.' });
    }
    const semantic = await mutateState(current => {
      const existing = current.jobs.find(job => job.idempotencyKey === semanticKey);
      if (existing) return existing;
      const record = current.records.find(value => value.materialId === material.id);
      const version = material.versions.find(value => value.id === material.currentVersionId)!;
      return createJobInState(current, { kind: 'extract', key: semanticKey, sourceId: material.sourceId,
        regionId: submission.cityId, subject: { type: 'material', id: material.id },
        inputVersionIds: [info.sourceVersion!.id],
        payload: { purpose: 'material_semantics', materialId: material.id, sourceVersionId: info.sourceVersion!.id,
          recordId: record?.id, storageKey: version.storageKey, contentType: version.contentType,
          filename: material.metadata.filename ?? null, rawHash: version.rawHash, target, manual: true,
          targetPriorityHint: rankMaterialSemantics({ title: material.title, text: info.version?.text ?? '' }, target),
          record: { externalId: record?.externalId, url: record?.url, title: material.title, kind: 'document', data: { target } }, ...extra } });
    }, { scope: { materialIds: [material.id], sourceIds: [material.sourceId], pendingJobs: true } });
    await updateResidentItem(item.id, { relevanceJobId: semantic.id, semanticJobId: semantic.id });
    return { relevanceJobId: semantic.id, semanticJobId: semantic.id };
  }
}

export async function findMaterialByResidentItemId(itemId: string): Promise<string | null> {
  const result = await dbPool().query<{ id: string }>(`SELECT id FROM materials WHERE dataset=$1 AND payload->'metadata'->>'residentSubmissionItemId'=$2 LIMIT 1`,
    [getActiveDataset(), itemId]);
  return result.rows[0]?.id ?? null;
}

async function loadMaterial(id: string): Promise<Material> {
  const state = await readState({ materialIds: [id], pendingJobs: true });
  const material = state.materials.find(value => value.id === id);
  if (!material) throw new Error('RESIDENT_MATERIAL_MISSING');
  return material;
}

export function cityForAlias(input: string, regions: Awaited<ReturnType<typeof getRegions>>) {
  const normalize = (value: string) => value.normalize('NFKC').toLocaleLowerCase('ru').replaceAll('ё', 'е').replace(/[^\p{L}\p{N}]+/gu, ' ').trim().replace(/\s+/gu, ' ');
  const sought = normalize(input);
  return regions.find(region => {
    if (region.kind !== 'city' || !region.publicEnabled) return false;
    const aliases = [...new Set([region.id, region.name, region.nameKk, ...cityAliases(region.name), ...cityAliases(region.nameKk),
      ...(region.id === 'oskemen' ? ['Оскемен', 'Ускемен', 'Уськаман', 'ускаман', 'Усть-Каменогорск',
        'Усть Каменогорск', 'Усть-Каменогорска', 'Өскемен', 'Oskemen', 'Ust Kamenogorsk', 'Ust-Kamenogorsk'] : [])])];
    return aliases.some(alias => normalize(alias) === sought);
  }) ?? null;
}


export async function findResidentCity(input: string) {
  return cityForAlias(input, await getRegions());
}

