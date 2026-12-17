// src/lib/persianMessages.ts — every user-facing string of the bot, in clear
// Persian with RTL-friendly formatting. Keep this file the single source of
// Telegram copy: flows and promptBuilder's summary pull from here.

import type { ErrorCategory } from './errors.js';

/** Persian digits for user-facing numbers (RTL-safe). */
export function toPersianDigits(input: string | number): string {
  const text = String(input);
  let out = '';
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    if (code >= 48 && code <= 57) out += String.fromCharCode(0x06f0 + (code - 48));
    else out += ch;
  }
  return out;
}

/** Formats a millimeter value for the summary. */
export function formatMm(mm: number): string {
  return `${toPersianDigits(Math.round(mm))} میلی‌متر`;
}

/** Formats a W×D dimension pair. */
export function formatDims(width: number, depth: number): string {
  return `${toPersianDigits(Math.round(width))}×${toPersianDigits(Math.round(depth))} میلی‌متر`;
}

/** Human remaining time for rate-limit replies. */
export function formatRemaining(seconds: number): string {
  const total = Math.max(1, Math.ceil(seconds));
  const minutes = Math.floor(total / 60);
  const rest = total % 60;
  if (minutes > 0 && rest > 0) return `${toPersianDigits(minutes)} دقیقه و ${toPersianDigits(rest)} ثانیه`;
  if (minutes > 0) return `${toPersianDigits(minutes)} دقیقه`;
  return `${toPersianDigits(rest)} ثانیه`;
}

/** Escapes user-controlled text for Telegram HTML parse mode. */
export function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export const P = {
  welcome:
    'سلام! 👋 من <b>Kitchen3D-AI</b> هستم؛ دستیار تبدیل اسکچ دست‌نویس آشپزخانه به رندر سه‌بعدی.\n\n' +
    '🖊 <b>نحوه استفاده:</b>\n' +
    '1️⃣ عکس یک نقشه آشپزخانه با متر و ابعاد دست‌نویس بفرستید (به صورت Photo، نه فایل).\n' +
    '2️⃣ در کپشن عکس، توضیحات دلخواه به فارسی یا انگلیسی بنویسید (رنگ، سبک، ابعاد، شکل L یا U، جای لوازم…) — اختیاری.\n' +
    '3️⃣ بدون کپشن، سبک دلخواه را از دکمه‌های زیر انتخاب کنید.\n\n' +
    '✨ خروجی‌ها:\n' +
    '• رندر سه‌بعدی فوتورئالیستی مطابق نقشه\n' +
    '• خلاصه فارسی ابعاد و تجهیزات استخراج‌شده\n' +
    '• نقشه فنی ۲بعدی با ابعاد (میلی‌متر)\n\n' +
    'ℹ️ دستورات: /start — /help',

  help:
    '📖 <b>راهنمای Kitchen3D-AI</b>\n\n' +
    '1️⃣ عکس اسکچ آشپزخانه را به صورت Photo بفرستید.\n' +
    '2️⃣ کپشن (اختیاری): مثلاً «سبک مدرن، کابینت خاکستری تیره، L شکل، یخچال سمت چپ».\n' +
    '3️⃣ پس از تحلیل، رندر سه‌بعدی + خلاصه ابعاد دریافت می‌کنید.\n\n' +
    '🎛 دکمه‌های زیر خلاصه:\n' +
    '• 🔄 <b>تولید مجدد</b> — رندر جدید از همان نقشه\n' +
    '• 🎨 <b>تغییر سبک</b> — انتخاب سبک جدید و رندر مجدد\n' +
    '• 📐 <b>نقشه فنی ۲بعدی</b> — نقشه ارتفاعی با ابعاد\n' +
    '• 🖼 <b>اسکچ جدید</b> — شروع دوباره\n\n' +
    '⚙️ سقف استفاده: ۵ تولید در هر ۱۰ دقیقه برای هر کاربر.\n' +
    'ℹ️ دستورات: /start — /help',

  askPhoto:
    '🖼 لطفاً یک <b>عکس</b> از اسکچ دست‌نویس آشپزخانه بفرستید (Photo، نه فایل).\n' +
    'در کپشن می‌توانید توضیحات سبک و ابعاد را هم بنویسید. /help',

  askStyle:
    '🎨 قبل از تحلیل، سبک دلخواه را انتخاب کنید:\n' +
    '(اگر توضیحی در کپشن عکس داشتید، همین حالا عکس را با کپشن بفرستید.)',

  askCustomStyle:
    '✍️ سبک دلخواه خود را در یک جمله بنویسید؛ مثلاً:\n' +
    '«کابینت سفید مات با دستگیره‌های مشکی و صفحه کور مرمری»',

  statusAnalyzing: '⏳ در حال تحلیل دقیق نقشه و ابعاد...',
  statusExtracted: '📐 مشخصات استخراج شد؛ در حال تولید رندر سه‌بعدی...',
  statusGenerating2D: '📐 در حال تولید نقشه فنی ۲بعدی...',
  statusRegenerating: '🔄 در حال تولید رندر جدید...',

  styleSaved: '✅ سبک ذخیره شد. حالا عکس اسکچ را بفرستید تا تحلیل شود.',
  customStyleSaved: '✅ سبک دلخواه ذخیره شد. حالا عکس اسکچ را بفرستید.',
  newSketchAsk:
    '🖼 بله! عکس اسکچ جدید را بفرستید — بدون کپشن هم سبک را از شما می‌پرسم. /help',

  noSpec:
    '❌ هنوز نقشه‌ای تحلیل نشده است. اول یک عکس اسکچ بفرستید تا مشخصات ساخته شود.',
  unknownAction: '❓ دکمه نامعتبر است. از دکمه‌های زیر خلاصه استفاده کنید.',
  customStylePendingOk: '✍️ خب، سبک دلخواه را بنویسید — همچنین می‌توانید کپشن بعدی عکس را با همان متن پر کنید.',
  documentInsteadOfPhoto:
    '⚠️ این فایل به صورت Photo ارسال نشده است. لطفاً عکس را از گالری به صورت <b>Photo</b> بفرستید تا قابل تحلیل باشد.',

  rateLimited: (retryAfterSec: number): string =>
    `⏳ سقف تولید (۵ مورد در ۱۰ دقیقه) پر شد.\n` +
    `لطفاً ${formatRemaining(retryAfterSec)} دیگر دوباره تلاش کنید.`,

  renderFailedButSpecOk:
    '⚠️ تحلیل نقشه انجام شد و خلاصه ابعاد آماده است، اما تولید تصویر ناموفق بود. ' +
    'از دکمه «🔄 تولید مجدد» استفاده کنید.',

  /** Maps an error category to a precise Persian message. */
  errorFor: (category: ErrorCategory): string => {
    switch (category) {
      case 'quota':
        return '⏳ سرویس مورد استفاده به سقف مجاز رسیده است (quota). اندکی بعد دوباره تلاش کنید.';
      case 'auth':
        return '🔑 کلید API یکی از سرویس‌ها نامعتبر است یا دسترسی ندارد. (۴۰۱/۴۰۳)';
      case 'timeout':
        return '⏱ پاسخ‌گویی سرویس بیش از حد طول کشید. لطفاً دوباره تلاش کنید.';
      case 'provider_outage':
        return '🌐 سرویس موقتاً در دسترس نیست یا خطای داخلی داد. لطفاً کمی بعد دوباره تلاش کنید.';
      case 'too_large':
        return '📦 حجم پاسخ سرویس از حد مجاز بیشتر بود. لطفاً دوباره تلاش کنید.';
      case 'invalid_image':
        return '🖼 تصویر ارسالی معتبر نیست یا کیفیت/اندازه کافی برای تحلیل ندارد. عکس واضح‌تری از کل نقشه بفرستید.';
      case 'invalid_input':
        return '📝 ورودی ارسالی توسط سرویس پذیرفته نشد. کپشن را ساده‌تر کنید و دوباره بفرستید.';
      case 'rate_limited':
        return '⏳ سقف تولید پر شد؛ لطفاً کمی صبر کنید.';
      case 'not_configured':
        return '🔑 هیچ کلید API تنظیم نشده است. متغیرهای GEMINI_API_KEY، GROQ_API_KEY، HF_TOKEN یا OPENROUTER_API_KEY را در .env قرار دهید.';
      case 'no_provider':
        return '🤖 همه سرویس‌های تحلیل در حال حاضر در دسترس نیستند. لطفاً چند دقیقه بعد دوباره تلاش کنید.';
      default:
        return '❌ خطای غیرمنتظره‌ای رخ داد. لطفاً دوباره تلاش کنید.';
    }
  },
} as const;

/** Persian labels for layouts, appliances and cabinet groups in the summary. */
export const LAYOUT_LABELS: Record<string, string> = {
  'L-Shape': 'L شکل',
  'U-Shape': 'U شکل',
  Straight: 'خطی (یک دیوار)',
  Island: 'جزیره‌ای',
  Other: 'سایر',
};

export const APPLIANCE_LABELS: Record<string, string> = {
  sink: 'سینک',
  hob: 'اجاق',
  hood: 'هود',
  oven: 'فر',
  microwave: 'مایکروویو',
  fridge: 'یخچال',
  dishwasher: 'ماشین ظرفشویی',
};

export const TALL_APPLIANCE_LABELS: Record<string, string> = {
  oven: 'فر',
  microwave: 'مایکروویو',
  fridge: 'یخچال',
  pantry: 'انباری',
  none: '—',
};

export const BUTTONS = {
  regen: '🔄 تولید مجدد',
  style: '🎨 تغییر سبک',
  elevation: '📐 نقشه فنی ۲بعدی',
  newSketch: '🖼 ارسال اسکچ جدید',
} as const;

export const STYLE_BUTTONS: Array<{ id: string; label: string }> = [
  { id: 'modern-gray', label: 'مدرن خاکستری تیره' },
  { id: 'wood-light', label: 'چوبی روشن' },
  { id: 'minimal-white', label: 'مینیمال سفید' },
  { id: 'industrial', label: 'صنعتی' },
  { id: 'custom', label: 'سبک دلخواه' },
];
