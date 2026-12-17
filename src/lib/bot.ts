// src/lib/bot.ts — the grammY bot: commands, message flows and inline-button
// routing. The platform never runs this file directly — src/handlers/*.ts
// re-export `toHandler(bot, '<update_type>')` for each update type we handle.

import { createBot } from '@grammyjs/tgcloud/grammy';
import { describeError, categoryOf } from './errors.js';
import {
  guardFlow,
  handleHelp,
  handleStart,
  onCallback,
  onDocument,
  onPhoto,
  onText,
} from './flows.js';
import { P } from './persianMessages.js';
import { log } from './logger.js';
import { sendText } from './tgcloudAdapter.js';

export const bot = createBot();

// Commands first: a matching command consumes the update.
bot.command('start', guardFlow('start', handleStart));
bot.command('help', guardFlow('help', handleHelp));

// Message flows (photo → analysis, documents → hint, text → guidance).
bot.on('message:photo', guardFlow('photo', onPhoto));
bot.on('message:document', guardFlow('document', onDocument));
bot.on('message:text', guardFlow('text', onText));

// Inline buttons: strict data validation lives inside onCallback.
bot.callbackQuery(/^k3d:[a-z0-9:-]{1,48}$/, guardFlow('callback', onCallback));

// Nothing may escape as an unhandled rejection: log it structurally and, when
// possible, tell the user in Persian. grammY's BotError carries the update's
// context on `err.ctx`.
bot.catch(async (err) => {
  const ctx = err.ctx;
  const chatId = ctx?.chat?.id ?? ctx?.from?.id;
  log('error', {
    event: 'bot.uncaught',
    category: categoryOf(err),
    chatId,
    msg: describeError(err),
  });
  if (chatId !== undefined) {
    try {
      await sendText(chatId, P.errorFor(categoryOf(err)), { parse_mode: 'HTML' });
    } catch (sendErr) {
      log('error', { event: 'bot.uncaught_reply_failed', chatId, msg: describeError(sendErr) });
    }
  }
});
