// src/lib/flows.ts — all Telegram UX logic: /start, /help, photo + caption
// flow, style keyboard, inline-button actions (regenerate, change style, 2D
// elevation, new sketch) and the full analysis → render → summary pipeline.
//
// Long work (vision + image generation) runs inside the update handler —
// the same proven pattern as other production tgcloud bots. Every phase
// starts with an immediate Persian status message, every failure ends with a
// precise Persian error, and every generation passes the per-user rate limit
// first. Outbound Telegram calls go through lib/tgcloudAdapter (platform
// `api` + `InputFile`); state lives in `kv`, counters in `cache`.

import { InlineKeyboard, type Context } from 'grammy';
import { AppError, categoryOf, describeError } from './errors.js';
import { generateRender, newSeed, sniffImageMeta, validateSketch } from './imageService.js';
import { log, newRequestId } from './logger.js';
import { BUTTONS, P, STYLE_BUTTONS } from './persianMessages.js';
import { build3DPositivePrompt, build2DElevationPrompt, buildNegativePrompt, buildPersianSummary, buildRenderCaption } from './promptBuilder.js';
import { checkRateLimit } from './rateLimit.js';
import { STYLE_CATALOG, findStyle, type StyleDefinition } from './styleCatalog.js';
import {
  clearPending,
  clearSketchState,
  loadLastFileId,
  loadPending,
  loadSpec,
  loadStylePref,
  saveLastFileId,
  savePending,
  saveSpec,
  saveStylePref,
} from './state.js';
import { renderSize } from './env.js';
import {
  answerCallback,
  deleteMessageSafe,
  downloadTelegramFile,
  editText,
  sendImage,
  sendText,
} from './tgcloudAdapter.js';
import { analyzeSketch, type VisionResult } from './visionService.js';
import type { KitchenSpec } from './kitchenSpec.js';

/** Telegram caps photos at 10 MB; the platform's getFile caps at 20 MB. */
const MAX_PHOTO_BYTES = 10 * 1024 * 1024;

// ── keyboards ───────────────────────────────────────────────────────────────

export function mainKeyboard(): InlineKeyboard {
  return new InlineKeyboard()
    .text(BUTTONS.regen, 'k3d:regen')
    .text(BUTTONS.style, 'k3d:style')
    .row()
    .text(BUTTONS.elevation, 'k3d:2d')
    .text(BUTTONS.newSketch, 'k3d:new');
}

export function styleKeyboard(): InlineKeyboard {
  const kb = new InlineKeyboard();
  for (let i = 0; i < STYLE_BUTTONS.length; i += 2) {
    const a = STYLE_BUTTONS[i];
    kb.text(a.label, `k3d:style:${a.id}`);
    const b = STYLE_BUTTONS[i + 1];
    if (b) kb.text(b.label, `k3d:style:${b.id}`);
    kb.row();
  }
  return kb;
}

const STYLE_IDS = STYLE_CATALOG.map((style) => style.id);

// ── small helpers ───────────────────────────────────────────────────────────

async function editStatusSafe(chatId: number, messageId: number, text: string): Promise<void> {
  try {
    await editText(chatId, messageId, text, { parse_mode: 'HTML' });
  } catch (err) {
    log('warn', { event: 'telegram.edit.failed', chatId, msg: describeError(err) });
  }
}

async function replyError(chatId: number, err: unknown, rq: string): Promise<void> {
  const category = categoryOf(err);
  log('error', { event: 'flow.failed', rq, chatId, category, msg: describeError(err) });
  try {
    await sendText(chatId, P.errorFor(category), { parse_mode: 'HTML' });
  } catch (sendErr) {
    log('error', { event: 'flow.error_reply_failed', rq, chatId, msg: describeError(sendErr) });
  }
}

/** Re-reads the user's sketch for image-to-image; null when unavailable. */
async function tryDownloadSketch(fileId: string, rq: string): Promise<{ bytes: Uint8Array; mimeType: string } | null> {
  try {
    const bytes = await downloadTelegramFile(fileId, MAX_PHOTO_BYTES, rq);
    const meta = sniffImageMeta(bytes);
    return meta ? { bytes, mimeType: meta.mime } : null;
  } catch (err) {
    log('warn', { event: 'sketch.redownload_failed', rq, msg: describeError(err) });
    return null;
  }
}

function filenameFor(mimeType: string, purpose: '3d' | 'elevation'): string {
  const ext = mimeType === 'image/png' ? 'png' : mimeType === 'image/webp' ? 'webp' : 'jpg';
  return purpose === 'elevation' ? `kitchen-elevation.${ext}` : `kitchen-3d.${ext}`;
}

/** Writes the chosen style (catalog or free text) into the spec. */
export function applyStyleToSpec(spec: KitchenSpec, styleName: string): void {
  const style: StyleDefinition | null = findStyle(styleName);
  if (style) {
    spec.style = {
      ...spec.style,
      name: style.name,
      colors: [...style.colors],
      materials: [...style.materials],
      lighting: style.lighting,
    };
  } else if (styleName.trim()) {
    spec.style = { ...spec.style, name: styleName.trim().slice(0, 120) };
  }
}

// ── render job (shared by analysis, regeneration, style change, 2D) ────────

interface RenderJob {
  chatId: number;
  userId: number;
  spec: KitchenSpec;
  sketch: { bytes: Uint8Array; mimeType: string } | null;
  statusId: number;
  rq: string;
  /** Sends the Persian summary with buttons after the image (first analysis). */
  sendSummary: boolean;
  visionProvider?: string;
  purpose: '3d' | 'elevation';
}

async function generateAndSendRender(job: RenderJob): Promise<void> {
  const seed = newSeed();
  const size = renderSize();
  try {
    const prompt =
      job.purpose === 'elevation' ? build2DElevationPrompt(job.spec) : build3DPositivePrompt(job.spec, { seed });
    const render = await generateRender({
      prompt,
      negativePrompt: job.purpose === 'elevation' ? undefined : buildNegativePrompt(),
      width: size.width,
      height: size.height,
      seed,
      sketch: job.purpose === '3d' ? job.sketch : null,
      purpose: job.purpose,
      rq: job.rq,
    });

    await sendImage(job.chatId, render.bytes, render.mimeType, filenameFor(render.mimeType, job.purpose), {
      caption: buildRenderCaption(job.spec, { provider: render.provider, purpose: job.purpose }),
    });

    if (job.sendSummary) {
      const summary = buildPersianSummary(job.spec, {
        generated3D: true,
        visionProvider: job.visionProvider,
        imageProvider: render.provider,
        layoutReconstructed: job.purpose === '3d' && render.layoutReconstructed && job.sketch !== null,
      });
      await sendText(job.chatId, summary, { parse_mode: 'HTML', replyMarkup: mainKeyboard() });
    } else if (job.purpose === 'elevation') {
      await sendText(job.chatId, '📐 نقشه فنی ۲بعدی با ابعاد میلی‌متری آماده شد.', {
        replyMarkup: mainKeyboard(),
      });
    }

    await deleteMessageSafe(job.chatId, job.statusId);
    log('info', {
      event: 'render.done',
      rq: job.rq,
      userId: job.userId,
      provider: render.provider,
      model: render.model,
      purpose: job.purpose,
      width: render.width,
      height: render.height,
      layoutReconstructed: render.layoutReconstructed,
    });
  } catch (err) {
    const category = categoryOf(err);
    log('error', {
      event: job.purpose === 'elevation' ? 'elevation.failed' : 'render.failed',
      rq: job.rq,
      userId: job.userId,
      chatId: job.chatId,
      category,
      msg: describeError(err),
    });
    if (job.sendSummary && job.purpose === '3d') {
      // The spec is valuable on its own — deliver it with a retry hint.
      await deleteMessageSafe(job.chatId, job.statusId);
      const summary = buildPersianSummary(job.spec, {
        generated3D: false,
        visionProvider: job.visionProvider,
        note: P.renderFailedButSpecOk,
      });
      await sendText(job.chatId, summary, { parse_mode: 'HTML', replyMarkup: mainKeyboard() });
    } else {
      await editStatusSafe(job.chatId, job.statusId, P.errorFor(category));
    }
  }
}

// ── analysis pipeline ───────────────────────────────────────────────────────

interface AnalysisInput {
  chatId: number;
  userId: number;
  fileId: string;
  text: string;
  styleName: string | null;
  rq: string;
}

async function startAnalysis(input: AnalysisInput): Promise<void> {
  const { chatId, userId, fileId, text, styleName, rq } = input;

  const decision = await checkRateLimit(userId);
  if (!decision.allowed) {
    await sendText(chatId, P.rateLimited(decision.retryAfterSec), { parse_mode: 'HTML' });
    return;
  }

  const statusId = await sendText(chatId, P.statusAnalyzing, { parse_mode: 'HTML' });
  let bytes: Uint8Array;
  let mimeType: string;
  let vision: VisionResult;

  try {
    bytes = await downloadTelegramFile(fileId, MAX_PHOTO_BYTES, rq);
    const meta = validateSketch(bytes, MAX_PHOTO_BYTES);
    mimeType = meta.mime;
    vision = await analyzeSketch({ image: bytes, mimeType, userText: text, styleHint: styleName, rq });
  } catch (err) {
    const category = categoryOf(err);
    log('error', { event: 'analysis.failed', rq, userId, chatId, category, msg: describeError(err) });
    await editStatusSafe(chatId, statusId, P.errorFor(category));
    return;
  }

  const spec = vision.spec;
  if (styleName) applyStyleToSpec(spec, styleName);
  await saveSpec(userId, spec);
  await saveLastFileId(userId, fileId);
  await editStatusSafe(chatId, statusId, P.statusExtracted);

  await generateAndSendRender({
    chatId,
    userId,
    spec,
    sketch: { bytes, mimeType },
    statusId,
    rq,
    sendSummary: true,
    visionProvider: vision.provider,
    purpose: '3d',
  });
}

// ── command handlers ────────────────────────────────────────────────────────

export async function handleStart(ctx: Context): Promise<void> {
  const chatId = ctx.chat?.id;
  if (!chatId) return;
  await sendText(chatId, P.welcome, { parse_mode: 'HTML' });
}

export async function handleHelp(ctx: Context): Promise<void> {
  const chatId = ctx.chat?.id;
  if (!chatId) return;
  await sendText(chatId, P.help, { parse_mode: 'HTML' });
}

// ── message handlers ────────────────────────────────────────────────────────

export async function onPhoto(ctx: Context): Promise<void> {
  const msg = ctx.message;
  if (!msg?.photo) return;
  const chatId = msg.chat.id;
  const userId = msg.from?.id ?? chatId;
  const rq = newRequestId();
  const photo = msg.photo[msg.photo.length - 1]; // largest size
  const caption = (msg.caption ?? '').trim();

  if (photo.file_size && photo.file_size > MAX_PHOTO_BYTES) {
    await sendText(chatId, P.errorFor('invalid_image'), { parse_mode: 'HTML' });
    return;
  }

  const savedStyle = await loadStylePref(userId);
  if (!caption && !savedStyle) {
    // Style is required before analysis — ask with the inline keyboard.
    await savePending(userId, { fileId: photo.file_id, caption: '', awaitingCustomStyle: false, createdAt: Date.now() });
    await sendText(chatId, P.askStyle, { parse_mode: 'HTML', replyMarkup: styleKeyboard() });
    return;
  }

  await clearPending(userId);
  await startAnalysis({
    chatId,
    userId,
    fileId: photo.file_id,
    text: caption,
    styleName: savedStyle,
    rq,
  });
}

export async function onDocument(ctx: Context): Promise<void> {
  const msg = ctx.message;
  if (!msg?.document) return;
  const chatId = msg.chat.id;
  const mime = msg.document.mime_type ?? '';
  await sendText(chatId, mime.startsWith('image/') ? P.documentInsteadOfPhoto : P.askPhoto, { parse_mode: 'HTML' });
}

export async function onText(ctx: Context): Promise<void> {
  const msg = ctx.message;
  if (!msg?.text) return;
  const chatId = msg.chat.id;
  const userId = msg.from?.id ?? chatId;
  const rq = newRequestId();
  const text = msg.text.trim();

  if (text.startsWith('/')) {
    // Unknown command — show the guide instead of the photo request.
    await sendText(chatId, P.help, { parse_mode: 'HTML' });
    return;
  }

  const pending = await loadPending(userId);

  if (pending?.awaitingCustomStyle) {
    const styleName = text.slice(0, 120);
    await saveStylePref(userId, styleName);
    await clearPending(userId);
    if (pending.fileId) {
      await startAnalysis({
        chatId,
        userId,
        fileId: pending.fileId,
        text: pending.caption ? `${pending.caption}\n${text}` : text,
        styleName,
        rq,
      });
    } else {
      await sendText(chatId, P.customStyleSaved, { parse_mode: 'HTML' });
    }
    return;
  }

  if (pending?.fileId) {
    // The user typed while the style keyboard was open: treat it as a custom
    // style (and keep their words as instructions too).
    const styleName = text.slice(0, 120);
    await saveStylePref(userId, styleName);
    await clearPending(userId);
    await startAnalysis({
      chatId,
      userId,
      fileId: pending.fileId,
      text: pending.caption ? `${pending.caption}\n${text}` : text,
      styleName,
      rq,
    });
    return;
  }

  await sendText(chatId, P.askPhoto, { parse_mode: 'HTML' });
}

// ── callback handler ────────────────────────────────────────────────────────

async function handleRegen(chatId: number, userId: number, rq: string): Promise<void> {
  const spec = await loadSpec(userId);
  if (!spec) {
    await sendText(chatId, P.noSpec, { parse_mode: 'HTML' });
    return;
  }
  const decision = await checkRateLimit(userId);
  if (!decision.allowed) {
    await sendText(chatId, P.rateLimited(decision.retryAfterSec), { parse_mode: 'HTML' });
    return;
  }
  const statusId = await sendText(chatId, P.statusRegenerating, { parse_mode: 'HTML' });
  const fileId = await loadLastFileId(userId);
  const sketch = fileId ? await tryDownloadSketch(fileId, rq) : null;
  await generateAndSendRender({
    chatId,
    userId,
    spec,
    sketch,
    statusId,
    rq,
    sendSummary: false,
    purpose: '3d',
  });
}

async function handleElevation(chatId: number, userId: number, rq: string): Promise<void> {
  const spec = await loadSpec(userId);
  if (!spec) {
    await sendText(chatId, P.noSpec, { parse_mode: 'HTML' });
    return;
  }
  const decision = await checkRateLimit(userId);
  if (!decision.allowed) {
    await sendText(chatId, P.rateLimited(decision.retryAfterSec), { parse_mode: 'HTML' });
    return;
  }
  const statusId = await sendText(chatId, P.statusGenerating2D, { parse_mode: 'HTML' });
  await generateAndSendRender({
    chatId,
    userId,
    spec,
    sketch: null,
    statusId,
    rq,
    sendSummary: false,
    purpose: 'elevation',
  });
}

async function handleStylePicked(
  chatId: number,
  userId: number,
  style: StyleDefinition,
  rq: string,
): Promise<void> {
  await saveStylePref(userId, style.name);

  const pending = await loadPending(userId);
  if (pending?.fileId) {
    // A photo is waiting for its style → run the full analysis now.
    await clearPending(userId);
    await startAnalysis({
      chatId,
      userId,
      fileId: pending.fileId,
      text: pending.caption,
      styleName: style.name,
      rq,
    });
    return;
  }

  const spec = await loadSpec(userId);
  if (spec) {
    // Style change on an analyzed sketch → restyle and re-render.
    applyStyleToSpec(spec, style.name);
    await saveSpec(userId, spec);
    const decision = await checkRateLimit(userId);
    if (!decision.allowed) {
      await sendText(chatId, P.rateLimited(decision.retryAfterSec), { parse_mode: 'HTML' });
      return;
    }
    const statusId = await sendText(chatId, P.statusRegenerating, { parse_mode: 'HTML' });
    const fileId = await loadLastFileId(userId);
    const sketch = fileId ? await tryDownloadSketch(fileId, rq) : null;
    await generateAndSendRender({
      chatId,
      userId,
      spec,
      sketch,
      statusId,
      rq,
      sendSummary: true,
      purpose: '3d',
    });
    return;
  }

  await sendText(chatId, P.styleSaved, { parse_mode: 'HTML' });
}

export async function onCallback(ctx: Context): Promise<void> {
  const cq = ctx.callbackQuery;
  if (!cq) return;
  const data = cq.data ?? '';
  const chatId = cq.message?.chat.id ?? cq.from.id;
  const userId = cq.from.id;
  const rq = newRequestId();

  // Strict callback-data validation: our prefix, lowercase id charset only.
  if (!data.startsWith('k3d:') || !/^k3d:[a-z0-9:-]{1,48}$/.test(data)) {
    await answerCallback(cq.id, P.unknownAction, true);
    return;
  }

  // Always acknowledge first — the pipeline below may take a while.
  try {
    await answerCallback(cq.id);
  } catch (err) {
    log('warn', { event: 'callback.answer_failed', rq, msg: describeError(err) });
  }

  try {
    switch (data) {
      case 'k3d:new': {
        await clearSketchState(userId);
        await sendText(chatId, P.newSketchAsk, { parse_mode: 'HTML' });
        return;
      }
      case 'k3d:style': {
        await sendText(chatId, P.askStyle, { parse_mode: 'HTML', replyMarkup: styleKeyboard() });
        return;
      }
      case 'k3d:regen': {
        await handleRegen(chatId, userId, rq);
        return;
      }
      case 'k3d:2d': {
        await handleElevation(chatId, userId, rq);
        return;
      }
      case 'k3d:style:custom': {
        const pending = (await loadPending(userId)) ?? {
          fileId: '',
          caption: '',
          awaitingCustomStyle: false,
          createdAt: Date.now(),
        };
        await savePending(userId, { ...pending, awaitingCustomStyle: true });
        await sendText(chatId, P.askCustomStyle, { parse_mode: 'HTML' });
        return;
      }
      default: {
        if (data.startsWith('k3d:style:')) {
          const styleId = data.slice('k3d:style:'.length);
          const style = findStyle(styleId);
          if (style) {
            await handleStylePicked(chatId, userId, style, rq);
            return;
          }
        }
        await sendText(chatId, P.unknownAction, { parse_mode: 'HTML' });
      }
    }
  } catch (err) {
    await replyError(chatId, err, rq);
  }
}

/** Wraps message-flow entry points so no rejection escapes the handler. */
export function guardFlow(name: string, flow: (ctx: Context) => Promise<void>): (ctx: Context) => Promise<void> {
  return async (ctx: Context) => {
    const rq = newRequestId();
    try {
      await flow(ctx);
    } catch (err) {
      const chatId = ctx.chat?.id ?? ctx.from?.id;
      log('error', { event: `flow.${name}.crashed`, rq, category: categoryOf(err), msg: describeError(err) });
      if (chatId !== undefined) {
        try {
          await sendText(chatId, P.errorFor(err instanceof AppError ? err.category : 'unknown'), { parse_mode: 'HTML' });
        } catch (sendErr) {
          log('error', { event: 'flow.crash_reply_failed', rq, msg: describeError(sendErr) });
        }
      }
    }
  };
}
