// src/handlers/callback_query.ts — the platform calls this for every
// `callback_query` update (our inline buttons). Builds to
// tgcloud/handlers/callback_query.js (official tgcloud layout).

import { toHandler } from '@grammyjs/tgcloud/grammy';
import { bot } from '../lib/bot.js';

export default toHandler(bot, 'callback_query');
