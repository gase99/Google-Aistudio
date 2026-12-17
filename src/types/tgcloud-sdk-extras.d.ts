// Type additions for the tgcloud platform `sdk` that @grammyjs/tgcloud@0.4.0
// does not declare yet — the persistent/volatile key-value stores `kv` and
// `cache` with their error types. Shapes follow the official tgcloud SDK
// reference shipped with @tgcloud/cli (docs/tgcloud-sdk.md): JSON values,
// TTLs in whole seconds, atomic add/replace/incr/decr/compareAndSwap, and
// `kv`-only list/entries/consistent reads.
//
// This file MUST stay a script (no top-level import/export) so its
// `declare module 'sdk'` block merges with the package's ambient
// declarations instead of becoming a module augmentation.

declare module 'sdk' {
  /** Read options shared by both stores. */
  interface TgcloudStoreReadOptions {
    /** Read the latest value instead of a possibly lagging replica (kv only). */
    consistent?: boolean;
    /** Return integers outside ±(2^53 − 1) as BigInt. */
    bigint?: boolean;
  }

  /** Write options shared by both stores. */
  interface TgcloudStoreWriteOptions {
    /** Time to live in whole seconds (1 … 2,592,000). */
    ttl?: number;
  }

  /**
   * The shared surface of the `cache` and `kv` stores. A miss is `null` /
   * `false`, never an exception; a refusal throws `CacheError` / `KvError`.
   */
  interface TgcloudKeyValueStore {
    get<T = unknown>(key: string, options?: TgcloudStoreReadOptions): Promise<T | null>;
    getMany<T = unknown>(keys: string[], options?: TgcloudStoreReadOptions): Promise<(T | null)[]>;
    set(key: string, value: unknown, options?: TgcloudStoreWriteOptions): Promise<boolean>;
    /** Writes only when the key is absent → `true` if written. */
    add(key: string, value: unknown, options?: TgcloudStoreWriteOptions): Promise<boolean>;
    /** Writes only when the key exists → `true` if written. */
    replace(key: string, value: unknown, options?: TgcloudStoreWriteOptions): Promise<boolean>;
    delete(key: string): Promise<boolean>;
    /**
     * Atomic counter. A missing key starts from zero and `ttl` applies only
     * then; on an existing key the original term is kept. With
     * `create: false` a missing key stays missing → `null`.
     */
    incr(
      key: string,
      delta?: number,
      options?: TgcloudStoreWriteOptions & { create?: boolean; bigint?: boolean },
    ): Promise<number | null>;
    decr(
      key: string,
      delta?: number,
      options?: { create?: boolean; bigint?: boolean },
    ): Promise<number | null>;
    /** Atomic compare-and-swap on the value as written. */
    compareAndSwap(
      key: string,
      expected: unknown,
      value: unknown,
      options?: TgcloudStoreWriteOptions,
    ): Promise<{ ok: boolean; value: unknown }>;
  }

  /** `kv` — persistent; a value stays until deleted or its TTL runs out. */
  interface TgcloudKvStore extends TgcloudKeyValueStore {
    list(options?: { prefix?: string; limit?: number; cursor?: string | null }): Promise<{
      keys: string[];
      cursor: string | null;
    }>;
    entries(options?: { prefix?: string; limit?: number; cursor?: string | null }): Promise<{
      entries: Array<[string, unknown]>;
      cursor: string | null;
    }>;
  }

  /** Refusal by the `cache` store (`LIMIT_EXCEEDED`, `INVALID_REQUEST`, …). */
  class CacheError extends Error {
    readonly type: string;
    readonly description: string;
    readonly parameters?: Record<string, unknown>;
  }

  /** Refusal by the `kv` store. */
  class KvError extends Error {
    readonly type: string;
    readonly description: string;
    readonly parameters?: Record<string, unknown>;
  }

  /** Persistent key-value store: last KitchenSpec, pending sketches, prefs. */
  const kv: TgcloudKvStore;

  /** Volatile key-value store: rate limiting and short-lived locks. */
  const cache: TgcloudKeyValueStore;
}
