import { hydrateFiles, type FileFlavor } from '@grammyjs/files';
import { Bot, Context, InlineKeyboard } from 'grammy';
import type { Update, User } from 'grammy/types';
import {
  appendResidentMessage, cancelResidentDraft, chooseResidentProject, claimPendingResidentUpdate,
  finishResidentUpdate, getResidentDraft, getResidentSession, listPendingResidentUpdates,
  makeStaleResidentUpdatesPending, saveResidentCity, saveResidentProjectPage, setResidentComposerMessage,
  startResidentSession, storeResidentUpdate, submitResidentDraft,
} from '../../../packages/db/src/index.js';
import type { ResidentMessageInput } from '../../../packages/db/src/resident-submissions.js';
import { buildResidentItems, residentFileLimit } from './content.js';
import { ResidentSubmissionPipeline, findResidentCity } from './submission-pipeline.js';

type ResidentContext = FileFlavor<Context>;
type ResidentBot = Bot<ResidentContext>;

export interface ResidentBotOptions {
  token: string;
  apiRoot?: string;
  automaticProcessing?: boolean;
}
export interface ResidentBotRuntime {
  bot: ResidentBot;
  pipeline: ResidentSubmissionPipeline;
  restoreUpdates(): Promise<void>;
}

const commandEntities = (entities: unknown) => Array.isArray(entities)
  ? entities.filter((entity): entity is { type: 'bot_command'; offset: number; length: number } => isRecord(entity)
    && entity.type === 'bot_command' && Number.isSafeInteger(entity.offset) && Number.isSafeInteger(entity.length))
  : [];
const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
function minimalUser(id: number): User { return { id, is_bot: false, first_name: '' }; }
function privateChat(value: unknown): { id: number; type: 'private'; first_name: string } | null {
  if (!isRecord(value) || value.type !== 'private' || !Number.isSafeInteger(value.id)) return null;
  return { id: value.id as number, type: 'private', first_name: '' };
}
function fileAttachment(value: unknown, type: 'document' | 'photo'): Record<string, unknown> | null {
  if (!isRecord(value) || typeof value.file_id !== 'string' || typeof value.file_unique_id !== 'string') return null;
  const result: Record<string, unknown> = { file_id: value.file_id, file_unique_id: value.file_unique_id };
  for (const [source, target] of [['file_name', 'file_name'], ['mime_type', 'mime_type'], ['file_size', 'file_size'], ['width', 'width'], ['height', 'height']] as const) {
    const field = value[source];
    if (typeof field === 'string' || Number.isSafeInteger(field)) result[target] = field;
  }
  if (type === 'photo') result.width ??= 1, result.height ??= 1;
  return result;
}
function durableMessage(value: unknown): Record<string, unknown> | null {
  if (!isRecord(value)) return null;
  const chat = privateChat(value.chat);
  const from = isRecord(value.from) && Number.isSafeInteger(value.from.id) ? minimalUser(value.from.id as number) : null;
  if (!chat || !from || !Number.isSafeInteger(value.message_id) || !Number.isSafeInteger(value.date)) return null;
  const message: Record<string, unknown> = { message_id: value.message_id, date: value.date, chat, from };
  if (typeof value.text === 'string') message.text = value.text;
  if (typeof value.caption === 'string') message.caption = value.caption;
  const entities = commandEntities(value.entities);
  if (entities.length) message.entities = entities;
  const captionEntities = commandEntities(value.caption_entities);
  if (captionEntities.length) message.caption_entities = captionEntities;
  if (typeof value.media_group_id === 'string') message.media_group_id = value.media_group_id;
  const document = fileAttachment(value.document, 'document');
  if (document) message.document = document;
  if (Array.isArray(value.photo)) {
    const photos = value.photo.map(photo => fileAttachment(photo, 'photo')).filter((photo): photo is Record<string, unknown> => !!photo);
    if (photos.length) message.photo = photos;
  }
  return message;
}
function durableUpdate(value: Update): Update | null {
  const update = value as unknown as Record<string, unknown>;
  if (!Number.isSafeInteger(update.update_id)) return null;
  const id = update.update_id as number;
  if (isRecord(update.message)) {
    const message = durableMessage(update.message);
    return message ? { update_id: id, message } as unknown as Update : null;
  }
  if (isRecord(update.callback_query)) {
    const callback = update.callback_query;
    const message = durableMessage(callback.message);
    if (!message || typeof callback.id !== 'string' || !isRecord(callback.from) || !Number.isSafeInteger(callback.from.id)
      || typeof callback.data !== 'string' || callback.data.length > 64) return null;
    return { update_id: id, callback_query: { id: callback.id, from: minimalUser(callback.from.id as number),
      message, data: callback.data } } as unknown as Update;
  }
  return null;
}
function privateUpdate(update: Update): boolean { return !!durableUpdate(update); }
function userAndChat(ctx: ResidentContext): { userId: string; chatId: string } | null {
  if (ctx.chat?.type !== 'private' || !ctx.from) return null;
  return { userId: String(ctx.from.id), chatId: String(ctx.chat.id) };
}
function projectKeyboard(items: { id: string; name: string }[], page: number, total: number): InlineKeyboard {
  const keyboard = new InlineKeyboard();
  for (const [index, project] of items.entries()) keyboard.text(project.name.slice(0, 64), `res:pick:${index}`).row();
  const pages = Math.max(1, Math.ceil(total / 8));
  if (page > 1) keyboard.text('‹ Назад', `res:page:${page - 1}`);
  if (page < pages) keyboard.text('Далее ›', `res:page:${page + 1}`);
  return keyboard;
}
function composerKeyboard(): InlineKeyboard {
  return new InlineKeyboard().text('Отправить обращение', 'res:send').text('Отменить', 'res:cancel');
}
function composerText(messages: ResidentMessageInput[]): string {
  try {
    const items = buildResidentItems(messages);
    return `Черновик заявки. Отдельных материалов: ${items.length}.\nДобавьте текст, документы, фотографии или ссылки; затем нажмите «Отправить обращение».`;
  } catch (error) {
    if (error instanceof Error && error.message === 'RESIDENT_ITEM_LIMIT') {
      return 'В заявке может быть не больше 20 материалов. Черновик можно отменить и начать заново.';
    }
    throw error;
  }
}
function isEditNotFound(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /message to edit not found|message can't be edited/iu.test(message);
}
function isEditNotModified(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /message is not modified/iu.test(message);
}
async function answerCallback(ctx: ResidentContext): Promise<void> {
  try { await ctx.answerCallbackQuery(); }
  catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (!/query is too old|query id is invalid/iu.test(message)) throw error;
  }
}
async function downloadResidentFile(bot: ResidentBot, fileId: string, maximumBytes: number): Promise<Uint8Array> {
  const file = await bot.api.getFile(fileId) as Awaited<ReturnType<typeof bot.api.getFile>> & { getUrl(): string };
  const url = new URL(file.getUrl());
  const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(30_000) });
  if (!response.ok || !response.body) throw new Error('RESIDENT_FILE_DOWNLOAD_FAILED');
  const headerSize = Number(response.headers.get('content-length'));
  if (Number.isFinite(headerSize) && headerSize > maximumBytes) throw new Error('RESIDENT_FILE_TOO_LARGE');
  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maximumBytes) {
        await reader.cancel();
        throw new Error('RESIDENT_FILE_TOO_LARGE');
      }
      chunks.push(Buffer.from(value));
    }
  } finally {
    reader.releaseLock();
  }
  if (total === 0) throw new Error('RESIDENT_FILE_DOWNLOAD_FAILED');
  return Buffer.concat(chunks, total);
}
export function createResidentBot(options: ResidentBotOptions): ResidentBotRuntime {
  const apiRoot = options.apiRoot?.replace(/\/+$/u, '');
  const bot = new Bot<ResidentContext>(options.token, { client: apiRoot ? { apiRoot } : undefined });
  bot.api.config.use(hydrateFiles(options.token, apiRoot ? { apiRoot } : undefined));
  const pipeline = new ResidentSubmissionPipeline({
    editMessageText: (chatId, messageId, text, extra) => bot.api.editMessageText(chatId, messageId, text,
      extra as Parameters<typeof bot.api.editMessageText>[3]),
  }, async (fileId, maximumBytes) => downloadResidentFile(bot, fileId, Math.min(maximumBytes, residentFileLimit)));
  const replaying = new Set<number>();
  bot.use(async (ctx, next) => {
    if (!privateUpdate(ctx.update)) return;
    const sanitized = durableUpdate(ctx.update);
    if (!sanitized || replaying.has(ctx.update.update_id)) return next();
    if (!await storeResidentUpdate(ctx.update.update_id, sanitized)) return;
    let failed = false;
    try { await next(); }
    catch (error) { failed = true; throw error; }
    finally { await finishResidentUpdate(ctx.update.update_id, failed); }
  });

  async function showProjectPage(ctx: ResidentContext, page: number, edit = false): Promise<void> {
    const identity = userAndChat(ctx);
    if (!identity) return;
    const session = await getResidentSession(identity.userId, identity.chatId);
    if (!session?.cityId || session.phase !== 'projects') return;
    const result = await pipeline.projectPage(session.cityId, page);
    await saveResidentProjectPage(identity.userId, identity.chatId, result.page, result.items.map(item => item.id));
    const pages = Math.max(1, Math.ceil(result.total / 8));
    const text = `Выберите ЖК в городе ${session.cityId === 'oskemen' ? 'Оскемен' : 'выбранном городе'} (страница ${result.page}/${pages}).`;
    const keyboard = projectKeyboard(result.items, result.page, result.total);
    if (edit && ctx.callbackQuery?.message) await ctx.editMessageText(text, { reply_markup: keyboard });
    else await ctx.reply(text, { reply_markup: keyboard });
  }

  async function refreshComposer(userId: string, chatId: string): Promise<void> {
    const draft = await getResidentDraft(userId, chatId);
    if (!draft) return;
    const text = composerText(draft.messages);
    if (draft.composeMessageId === null) {
      const sent = await bot.api.sendMessage(chatId, text, { reply_markup: composerKeyboard() });
      await setResidentComposerMessage(userId, chatId, sent.message_id);
      return;
    }
    try {
      await bot.api.editMessageText(chatId, draft.composeMessageId, text, { reply_markup: composerKeyboard() });
    } catch (error) {
      if (!isEditNotFound(error)) throw error;
      const sent = await bot.api.sendMessage(chatId, text, { reply_markup: composerKeyboard() });
      await setResidentComposerMessage(userId, chatId, sent.message_id);
    }
  }

  async function appendMessage(ctx: ResidentContext): Promise<void> {
    const identity = userAndChat(ctx);
    if (!identity || !ctx.msg) return;
    const session = await getResidentSession(identity.userId, identity.chatId);
    if (!session || session.phase !== 'composing') return;
    const message = ctx.msg;
    const media: ResidentMessageInput['media'] = [];
    if (message.document) media.push({ type: 'document', fileId: message.document.file_id,
      uniqueId: message.document.file_unique_id, fileName: message.document.file_name ?? null,
      contentType: message.document.mime_type ?? null, fileSize: message.document.file_size ?? null });
    if (message.photo?.length) {
      const photo = message.photo.at(-1)!;
      media.push({ type: 'photo', fileId: photo.file_id, uniqueId: photo.file_unique_id, fileName: null,
        contentType: 'image/jpeg', fileSize: photo.file_size ?? null });
    }
    const input: ResidentMessageInput = { messageId: message.message_id, mediaGroupId: message.media_group_id ?? null,
      messageDate: new Date(message.date * 1000), text: message.text ?? message.caption ?? '', media };
    if (!await appendResidentMessage({ telegramUserId: identity.userId, chatId: identity.chatId, message: input })) return;
    await refreshComposer(identity.userId, identity.chatId);
  }

  async function selectProject(ctx: ResidentContext, index: number): Promise<void> {
    const identity = userAndChat(ctx);
    if (!identity || !ctx.callbackQuery?.message) return;
    let draft = await chooseResidentProject({ telegramUserId: identity.userId, chatId: identity.chatId, index });
    if (!draft) {
      const existing = await getResidentDraft(identity.userId, identity.chatId);
      if (!existing) return;
      // A replay after the selection transaction restores the same composer rather than losing the draft.
      draft = existing.submission;
    }
    const body = `Вы выбрали: ${draft.projectName}.\n\n1. Отправьте в этот чат текст обращения и все материалы: ссылки, документы и фотографии. Можно отправить несколько сообщений.\n2. Когда всё добавите, нажмите «Отправить обращение» или отправьте команду /send.`;
    const keyboard = composerKeyboard();
    let messageId = ctx.callbackQuery.message.message_id;
    try { await ctx.editMessageText(body, { reply_markup: keyboard }); }
    catch (error) {
      if (!isEditNotFound(error)) throw error;
      const sent = await ctx.api.sendMessage(identity.chatId, body, { reply_markup: keyboard });
      messageId = sent.message_id;
    }
    await setResidentComposerMessage(identity.userId, identity.chatId, messageId);
  }

  async function submit(ctx: ResidentContext): Promise<void> {
    const identity = userAndChat(ctx);
    if (!identity) return;
    const draft = await getResidentDraft(identity.userId, identity.chatId);
    if (!draft) { await ctx.reply('Черновик не найден. Начните с /start.'); return; }
    let items;
    try { items = buildResidentItems(draft.messages); }
    catch (error) {
      if (error instanceof Error && error.message === 'RESIDENT_ITEM_LIMIT') {
        await refreshComposer(identity.userId, identity.chatId);
        return;
      }
      throw error;
    }
    if (!items.length) {
      await refreshComposer(identity.userId, identity.chatId);
      return;
    }
    if (draft.composeMessageId === null) {
      await refreshComposer(identity.userId, identity.chatId);
      await ctx.reply('Черновик восстановлен. Нажмите «Отправить обращение» ещё раз, чтобы подтвердить отправку.');
      return;
    }
    let submission;
    try {
      submission = await submitResidentDraft({ telegramUserId: identity.userId, chatId: identity.chatId, receiptMessageId: draft.composeMessageId, items });
    } catch (error) {
      if (error instanceof Error && error.message === 'RESIDENT_SUBMISSION_LIMIT') {
        await ctx.api.editMessageText(identity.chatId, draft.composeMessageId,
          'Достигнут лимит: не более 5 заявок за 24 часа. Черновик не отправлен.', { reply_markup: { inline_keyboard: [] } });
        return;
      }
      throw error;
    }
    if (!submission) { await ctx.reply('Заявка уже отправлена или черновик завершён. Начните заново командой /start.'); return; }
    await ctx.api.editMessageText(identity.chatId, draft.composeMessageId,
      `Заявка №${submission.receiptNumber} отправлена в обработку.\nЖК: ${submission.projectName}\nМатериалы и их принадлежность проверяются отдельно.`,
      { reply_markup: { inline_keyboard: [] } });
    if (options.automaticProcessing !== false) void pipeline.processPending().catch(() => console.error('Resident submission processing failed'));
  }

  bot.command('start', async ctx => {
    const identity = userAndChat(ctx);
    if (!identity) return;
    await startResidentSession(identity.userId, identity.chatId);
    await ctx.reply('Здравствуйте! Я бот для обращений граждан в акимат по вопросам жилой застройки. Здесь можно сообщить о проблеме с жилым комплексом и передать документы, фотографии или ссылки.\n\nВ каком городе находится жилой комплекс?');
  });
  bot.command('cancel', async ctx => {
    const identity = userAndChat(ctx);
    if (!identity) return;
    const cancelled = await cancelResidentDraft(identity.userId, identity.chatId);
    await ctx.reply(cancelled ? 'Черновик отменён. Чтобы подать новое обращение, используйте /start.' : 'Активного черновика нет. Используйте /start.');
  });
  bot.command('send', submit);
  bot.callbackQuery(/^res:page:(\d+)$/u, async ctx => {
    const page = Number(ctx.match[1]);
    const identity = userAndChat(ctx);
    if (!identity) return;
    await ctx.answerCallbackQuery();
    await showProjectPage(ctx, page, true);
  });
  bot.callbackQuery(/^res:pick:(\d+)$/u, async ctx => {
    await ctx.answerCallbackQuery();
    await selectProject(ctx, Number(ctx.match[1]));
  });
  bot.callbackQuery('res:send', async ctx => { await ctx.answerCallbackQuery(); await submit(ctx); });
  bot.callbackQuery('res:cancel', async ctx => {
    const identity = userAndChat(ctx);
    await ctx.answerCallbackQuery();
    if (!identity) return;
    const cancelled = await cancelResidentDraft(identity.userId, identity.chatId);
    if (cancelled && ctx.callbackQuery.message) await ctx.editMessageText('Черновик отменён.', { reply_markup: { inline_keyboard: [] } });
  });
  bot.on('message:text', async ctx => {
    const identity = userAndChat(ctx);
    if (!identity) return;
    const session = await getResidentSession(identity.userId, identity.chatId);
    if (!session) { await ctx.reply('Чтобы начать обращение, используйте /start.'); return; }
    if (session.phase === 'city') {
      const city = await findResidentCity(ctx.msg.text);
      if (!city) { await ctx.reply('Не удалось распознать город. Напишите Оскемен, Өскемен или Усть-Каменогорск.'); return; }
      await saveResidentCity(identity.userId, identity.chatId, city.id);
      await showProjectPage(ctx, 1);
      return;
    }
    if (session.phase === 'composing') { await appendMessage(ctx); return; }
    await ctx.reply('Выберите ЖК в списке выше. Для нового города используйте /start.');
  });
  bot.on(['message:document', 'message:photo'], appendMessage);
  bot.on('message:caption', appendMessage);
  bot.catch(() => console.error('Resident Telegram update failed'));

  return {
    bot, pipeline,
    async restoreUpdates() {
      await makeStaleResidentUpdatesPending();
      for (const update of await listPendingResidentUpdates()) {
        if (!await claimPendingResidentUpdate(update.updateId)) continue;
        replaying.add(update.updateId);
        try {
          await bot.handleUpdate(update.payload as Update);
          await finishResidentUpdate(update.updateId);
        } catch {
          await finishResidentUpdate(update.updateId, true);
        } finally { replaying.delete(update.updateId); }
      }
    },
  };
}
