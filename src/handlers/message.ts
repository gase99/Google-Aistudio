// src/handlers/message.ts — the platform calls this for every `message`
// update. Builds to tgcloud/handlers/message.js (official tgcloud layout).

import { toHandler } from '@grammyjs/tgcloud/grammy';
import { bot } from '../lib/bot.js';

export default toHandler(bot, 'message');
