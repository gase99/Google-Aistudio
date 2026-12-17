// src/lib/state.ts — the bot's persistent per-user state on `kv`:
// the last KitchenSpec (24 h, for regeneration / style changes / 2D), the
// sketch waiting for a style choice (1 h), the last photo file_id (24 h, so
// regeneration can still do image-to-image) and the saved style preference
// (30 d). Everything is JSON ≤ 64 KB and re-validated on read — a corrupt
// value degrades to "no state", never to a crash.

import type { KitchenSpec } from './kitchenSpec.js';
import { KitchenSpecSchema } from './kitchenSpec.js';
import { log } from './logger.js';
import { kvDelete, kvGet, kvSet } from './tgcloudAdapter.js';

const SPEC_TTL_SEC = 24 * 3600;
const FILE_TTL_SEC = 24 * 3600;
const PENDING_TTL_SEC = 3600;
const STYLE_TTL_SEC = 30 * 24 * 3600;

export interface PendingSketch {
  /** Telegram file_id of the photo waiting for a style choice ('' when the user is only setting a preference). */
  fileId: string;
  /** Caption captured with the photo, if any. */
  caption: string;
  /** True while waiting for a free-text custom style. */
  awaitingCustomStyle: boolean;
  createdAt: number;
}

const specKey = (userId: number): string => `k3d:spec:${userId}`;
const fileKey = (userId: number): string => `k3d:file:${userId}`;
const pendingKey = (userId: number): string => `k3d:pending:${userId}`;
const styleKey = (userId: number): string => `k3d:style:${userId}`;

export async function saveSpec(userId: number, spec: KitchenSpec): Promise<void> {
  await kvSet(specKey(userId), spec, SPEC_TTL_SEC);
}

/** Loads and re-validates the last spec; any problem → null. */
export async function loadSpec(userId: number): Promise<KitchenSpec | null> {
  const raw = await kvGet<unknown>(specKey(userId));
  if (raw === null || raw === undefined) return null;
  const parsed = KitchenSpecSchema.safeParse(raw);
  if (!parsed.success) {
    log('warn', { event: 'state.spec_invalid', userId });
    return null;
  }
  return parsed.data;
}

export async function clearSpec(userId: number): Promise<void> {
  await kvDelete(specKey(userId));
}

export async function saveLastFileId(userId: number, fileId: string): Promise<void> {
  await kvSet(fileKey(userId), fileId, FILE_TTL_SEC);
}

export async function loadLastFileId(userId: number): Promise<string | null> {
  const value = await kvGet<unknown>(fileKey(userId));
  return typeof value === 'string' && value.length > 0 ? value : null;
}

export async function savePending(userId: number, pending: PendingSketch): Promise<void> {
  await kvSet(pendingKey(userId), pending, PENDING_TTL_SEC);
}

export async function loadPending(userId: number): Promise<PendingSketch | null> {
  const value = await kvGet<unknown>(pendingKey(userId));
  if (!value || typeof value !== 'object') return null;
  const record = value as Partial<PendingSketch>;
  if (typeof record.fileId !== 'string') return null;
  return {
    fileId: record.fileId,
    caption: typeof record.caption === 'string' ? record.caption : '',
    awaitingCustomStyle: record.awaitingCustomStyle === true,
    createdAt: typeof record.createdAt === 'number' ? record.createdAt : 0,
  };
}

export async function clearPending(userId: number): Promise<void> {
  await kvDelete(pendingKey(userId));
}

export async function saveStylePref(userId: number, styleName: string): Promise<void> {
  await kvSet(styleKey(userId), styleName.slice(0, 120), STYLE_TTL_SEC);
}

export async function loadStylePref(userId: number): Promise<string | null> {
  const value = await kvGet<unknown>(styleKey(userId));
  return typeof value === 'string' && value.length > 0 ? value : null;
}

/** Clears everything a new sketch should reset (style preference is kept). */
export async function clearSketchState(userId: number): Promise<void> {
  await clearSpec(userId);
  await clearPending(userId);
  await kvDelete(fileKey(userId));
}
