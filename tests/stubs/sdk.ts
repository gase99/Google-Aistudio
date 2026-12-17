// tests/stubs/sdk.ts — an offline stand-in for the tgcloud platform `sdk`,
// wired into vitest through resolve.alias. It implements exactly the surface
// this bot imports — fetch (with injectable responses), api (recording every
// call), kv/cache (in-memory with TTL semantics) and the error/file classes —
// so provider fallback, rate limiting and state logic run without a network
// or a Telegram backend.

// ── fetch ───────────────────────────────────────────────────────────────────

type FetchMock = (url: string, init?: Record<string, unknown>) => Promise<unknown>;
let fetchMock: FetchMock | null = null;

export function __setFetchMock(fn: FetchMock | null): void {
  fetchMock = fn;
}

interface HeaderLike {
  get(name: string): string | null;
  has(name: string): boolean;
  keys(): IterableIterator<string>;
  entries(): IterableIterator<[string, string]>;
}

function makeHeaders(init: Record<string, string>): HeaderLike {
  const map = new Map(Object.entries(init).map(([k, v]) => [k.toLowerCase(), v]));
  return {
    get: (name) => map.get(name.toLowerCase()) ?? null,
    has: (name) => map.has(name.toLowerCase()),
    keys: () => map.keys(),
    entries: () => map.entries(),
  };
}

function makeResponse(
  status: number,
  body: { text: string; bytes: Uint8Array },
  contentType: string,
  url = 'https://mock.test/',
): Record<string, unknown> {
  const headers = makeHeaders({ 'content-type': contentType });
  let used = false;
  const read = (): void => {
    if (used) throw new TypeError('body used already');
    used = true;
  };
  return {
    status,
    statusText: status === 200 ? 'OK' : 'Error',
    ok: status >= 200 && status < 300,
    url,
    headers,
    get bodyUsed() {
      return used;
    },
    json: async () => {
      read();
      return JSON.parse(body.text);
    },
    text: async () => {
      read();
      return body.text;
    },
    body: {
      async *[Symbol.asyncIterator]() {
        read();
        yield body.bytes;
      },
    },
  };
}

/** 200 JSON response helper. */
export function __jsonResponse(status: number, data: unknown, url?: string): unknown {
  return makeResponse(status, { text: JSON.stringify(data), bytes: new TextEncoder().encode(JSON.stringify(data)) }, 'application/json', url);
}

/** Binary response helper (images). */
export function __bytesResponse(status: number, bytes: Uint8Array, contentType = 'image/png', url?: string): unknown {
  return makeResponse(status, { text: '', bytes }, contentType, url);
}

/** Plain-text response helper (HTML error pages, etc.). */
export function __textResponse(status: number, text: string, contentType = 'text/html; charset=utf-8', url?: string): unknown {
  return makeResponse(status, { text, bytes: new TextEncoder().encode(text) }, contentType, url);
}

export const fetch = (url: string, init?: Record<string, unknown>): Promise<unknown> => {
  if (!fetchMock) return Promise.reject(new Error(`sdk fetch: no mock registered for ${url}`));
  return fetchMock(url, init);
};

// ── errors & files ──────────────────────────────────────────────────────────

export class BotApiError extends Error {
  readonly code: number;
  readonly description: string;
  readonly method: string;
  readonly parameters?: Record<string, unknown>;
  constructor(description: string, opts: { code?: number; method?: string; parameters?: Record<string, unknown> } = {}) {
    super(description);
    this.name = 'BotApiError';
    this.code = opts.code ?? 400;
    this.description = description;
    this.method = opts.method ?? 'unknown';
    this.parameters = opts.parameters;
  }
}

export class EndpointError extends Error {
  readonly description: string;
  readonly parameters: Record<string, unknown>;
  constructor(description: string, parameters: Record<string, unknown> = {}) {
    super(description);
    this.name = 'EndpointError';
    this.description = description;
    this.parameters = parameters;
  }
}

export class CacheError extends Error {
  readonly type: string;
  readonly description: string;
  readonly parameters?: Record<string, unknown>;
  constructor(type: string, description: string, parameters?: Record<string, unknown>) {
    super(description);
    this.name = 'CacheError';
    this.type = type;
    this.description = description;
    this.parameters = parameters;
  }
}

export class KvError extends CacheError {
  constructor(type: string, description: string, parameters?: Record<string, unknown>) {
    super(type, description, parameters);
    this.name = 'KvError';
  }
}

export class InputFile {
  readonly bytes: Uint8Array;
  readonly filename: string;
  readonly type?: string;
  constructor(bytes: Uint8Array | ArrayBuffer, filename: string, opts: { type?: string } = {}) {
    this.bytes = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    this.filename = filename;
    this.type = opts.type;
  }
}

// ── api ─────────────────────────────────────────────────────────────────────

interface ApiCall {
  method: string;
  params: Record<string, unknown>;
}

const apiCalls: ApiCall[] = [];
const files = new Map<string, Uint8Array>();
let messageCounter = 1000;

export function __apiCalls(): ApiCall[] {
  return apiCalls;
}

export function __setFile(fileId: string, bytes: Uint8Array): void {
  files.set(fileId, bytes);
}

function record(method: string, params: Record<string, unknown>): void {
  apiCalls.push({ method, params });
}

function reply(): { message_id: number } {
  messageCounter += 1;
  return { message_id: messageCounter };
}

export const api = {
  async sendMessage(params: Record<string, unknown>) {
    record('sendMessage', params);
    return reply();
  },
  async sendPhoto(params: Record<string, unknown>) {
    record('sendPhoto', params);
    return reply();
  },
  async sendDocument(params: Record<string, unknown>) {
    record('sendDocument', params);
    return reply();
  },
  async editMessageText(params: Record<string, unknown>) {
    record('editMessageText', params);
    return { message_id: Number(params.message_id ?? 0) };
  },
  async deleteMessage(params: Record<string, unknown>) {
    record('deleteMessage', params);
    return true;
  },
  async answerCallbackQuery(params: Record<string, unknown>) {
    record('answerCallbackQuery', params);
    return true;
  },
  async getFileContent(file: string | { file_id: string }) {
    const fileId = typeof file === 'string' ? file : file.file_id;
    record('getFileContent', { file_id: fileId });
    const bytes = files.get(fileId);
    if (!bytes) throw new BotApiError('file not found', { code: 400, method: 'getFileContent' });
    return bytes;
  },
  async getMe() {
    record('getMe', {});
    return { id: 42, is_bot: true, first_name: 'TestBot', username: 'test_bot', can_join_groups: true, can_read_all_group_messages: false, supports_inline_queries: false };
  },
};

// ── kv / cache stores ───────────────────────────────────────────────────────

interface StoreEntry {
  value: unknown;
  expiresAt: number | null; // epoch ms, null = no TTL
}

const kvStore = new Map<string, StoreEntry>();
const cacheStore = new Map<string, StoreEntry>();
let storesBroken = false;

/** Test switch: make kv/cache throw (adapter must degrade gracefully). */
export function __setStoresBroken(broken: boolean): void {
  storesBroken = broken;
}

export function __reset(): void {
  fetchMock = null;
  apiCalls.length = 0;
  files.clear();
  kvStore.clear();
  cacheStore.clear();
  storesBroken = false;
  messageCounter = 1000;
}

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function liveEntry(map: Map<string, StoreEntry>, key: string): StoreEntry | null {
  const entry = map.get(key);
  if (!entry) return null;
  if (entry.expiresAt !== null && entry.expiresAt <= Date.now()) {
    map.delete(key);
    return null;
  }
  return entry;
}

function expiryFrom(opts?: { ttl?: number }): number | null {
  return opts?.ttl !== undefined ? Date.now() + opts.ttl * 1000 : null;
}

function assertNotBroken(): void {
  if (storesBroken) throw new CacheError('UNAVAILABLE', 'store unavailable');
}

function makeStore(map: Map<string, StoreEntry>) {
  return {
    async get<T>(key: string): Promise<T | null> {
      assertNotBroken();
      const entry = liveEntry(map, key);
      return entry ? (clone(entry.value) as T) : null;
    },
    async getMany<T>(keys: string[]): Promise<(T | null)[]> {
      assertNotBroken();
      return keys.map((key) => {
        const entry = liveEntry(map, key);
        return entry ? (clone(entry.value) as T) : null;
      });
    },
    async set(key: string, value: unknown, opts?: { ttl?: number }): Promise<boolean> {
      assertNotBroken();
      map.set(key, { value: clone(value), expiresAt: expiryFrom(opts) });
      return true;
    },
    async add(key: string, value: unknown, opts?: { ttl?: number }): Promise<boolean> {
      assertNotBroken();
      if (liveEntry(map, key)) return false;
      map.set(key, { value: clone(value), expiresAt: expiryFrom(opts) });
      return true;
    },
    async replace(key: string, value: unknown, opts?: { ttl?: number }): Promise<boolean> {
      assertNotBroken();
      if (!liveEntry(map, key)) return false;
      map.set(key, { value: clone(value), expiresAt: expiryFrom(opts) });
      return true;
    },
    async delete(key: string): Promise<boolean> {
      assertNotBroken();
      const existed = liveEntry(map, key) !== null;
      map.delete(key);
      return existed;
    },
    async incr(key: string, delta = 1, opts?: { ttl?: number; create?: boolean }): Promise<number | null> {
      assertNotBroken();
      const entry = liveEntry(map, key);
      if (!entry) {
        if (opts?.create === false) return null;
        map.set(key, { value: delta, expiresAt: expiryFrom(opts) });
        return delta;
      }
      if (typeof entry.value !== 'number') {
        throw new CacheError('NOT_A_NUMBER', 'value is not a number');
      }
      // The original term is kept — exactly the platform semantics.
      entry.value += delta;
      return entry.value;
    },
    async decr(key: string, delta = 1, opts?: { create?: boolean }): Promise<number | null> {
      return this.incr(key, -delta, opts as { ttl?: number; create?: boolean } | undefined);
    },
    async compareAndSwap(
      key: string,
      expected: unknown,
      value: unknown,
      opts?: { ttl?: number },
    ): Promise<{ ok: boolean; value: unknown }> {
      assertNotBroken();
      const entry = liveEntry(map, key);
      const current = entry ? entry.value : null;
      const matches = JSON.stringify(current) === JSON.stringify(expected);
      if (matches) {
        map.set(key, { value: clone(value), expiresAt: expiryFrom(opts) });
        return { ok: true, value: clone(value) };
      }
      return { ok: false, value: current === null ? null : clone(current) };
    },
  };
}

const kvBase = makeStore(kvStore);
const cacheBase = makeStore(cacheStore);

function paginate(map: Map<string, StoreEntry>, prefix: string | undefined, limit: number, cursor: string | null): string[] {
  const keys = [...map.keys()]
    .filter((key) => (prefix ? key.startsWith(prefix) : true))
    .filter((key) => liveEntry(map, key) !== null)
    .sort();
  const start = cursor ? keys.findIndex((key) => key > cursor) + 1 : 0;
  return keys.slice(start, start + limit);
}

export const kv = {
  ...kvBase,
  async list(options: { prefix?: string; limit?: number; cursor?: string | null } = {}): Promise<{ keys: string[]; cursor: string | null }> {
    assertNotBroken();
    const limit = Math.min(Math.max(options.limit ?? 100, 1), 1000);
    const keys = paginate(kvStore, options.prefix, limit, options.cursor ?? null);
    const last = keys[keys.length - 1];
    return { keys, cursor: keys.length === limit && last !== undefined ? last : null };
  },
  async entries(options: { prefix?: string; limit?: number; cursor?: string | null } = {}): Promise<{ entries: Array<[string, unknown]>; cursor: string | null }> {
    assertNotBroken();
    const limit = Math.min(Math.max(options.limit ?? 100, 1), 100);
    const keys = paginate(kvStore, options.prefix, limit, options.cursor ?? null);
    const last = keys[keys.length - 1];
    const entries = keys.map((key) => [key, clone(liveEntry(kvStore, key)!.value)] as [string, unknown]);
    return { entries, cursor: keys.length === limit && last !== undefined ? last : null };
  },
};

export const cache = cacheBase;

// ── module registry check ───────────────────────────────────────────────────

export const __stubName = 'tgcloud-sdk-test-stub';

// ── db (only referenced by the vendored @grammyjs/tgcloud/grammy module) ────
// This bot keeps all state in kv/cache, so the database surface is a guarded
// stub: importing works, calling fails loudly.

export const db = new Proxy(
  {},
  {
    get(_target, prop) {
      throw new Error(`db.${String(prop)} is not available in tests (state lives in kv/cache)`);
    },
  },
);

export const eq = (left: unknown, right: unknown): { op: 'eq'; left: unknown; right: unknown } => ({
  op: 'eq',
  left,
  right,
});

export const and = (...parts: unknown[]): { op: 'and'; parts: unknown[] } => ({ op: 'and', parts });
