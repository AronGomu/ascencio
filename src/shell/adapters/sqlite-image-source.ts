import type {
  CardImageLease,
  CardImageSource,
} from "../../cards/images/index.ts";
import type { CardCode, CardImageVariant } from "../../cards/index.ts";
import type {
  ContentQueries,
  ContentQuery,
  QueryMap,
  StorageFailure,
} from "../../storage/index.ts";
import {
  LiveMediaLeases,
  MediaReadLimiter,
  toBlobPart,
} from "./live-media-leases.ts";

const MAXIMUM_UNLEASED_BYTES = 64 * 1024 * 1024;
const MAX_CONCURRENT_FETCHES = 8;

interface CacheEntry {
  readonly path: string;
  readonly url: string;
  readonly bytes: number;
  leases: number;
  revoked: boolean;
}

interface PendingRead {
  readonly controller: AbortController;
  promise: Promise<CacheEntry | null>;
  waiters: number;
  settled: boolean;
}

export interface SqliteCardImageSource extends CardImageSource {
  close(): void;
}

export function createSqliteCardImageSource(
  content: ContentQueries,
  pool = new SqliteImageLeasePool(content),
  ownsPool = true,
): SqliteCardImageSource {
  return Object.freeze({
    acquire: async (
      code: CardCode,
      variant: CardImageVariant,
      signal: AbortSignal,
    ) => {
      const path = `cards/${variant}/${code}.jpg`;
      return await pool.acquire(
        `card-library:${path}`,
        { kind: "asset", packageId: "card-library", path },
        signal,
      );
    },
    close: () => {
      if (ownsPool) pool.close();
    },
  });
}

type ImageQuery = Extract<
  ContentQuery,
  { readonly kind: "asset" | "set-image" }
>;

export class SqliteImageLeasePool {
  readonly #live: LiveMediaLeases | null;
  readonly #content: ContentQueries;
  readonly #limiter = new MediaReadLimiter(MAX_CONCURRENT_FETCHES);
  readonly #cache = new Map<string, CacheEntry>();
  readonly #unleased = new Map<string, CacheEntry>();
  readonly #pending = new Map<string, PendingRead>();
  #unleasedBytes = 0;
  #closed = false;

  constructor(content: ContentQueries) {
    this.#content = content;
    this.#live =
      content.mediaRevision || content.readMedia
        ? new LiveMediaLeases(content)
        : null;
  }

  async acquire(
    key: string,
    request: ImageQuery,
    signal: AbortSignal,
  ): Promise<CardImageLease | null> {
    if (this.#live) return this.#live.acquire(key, request, signal);
    if (this.#closed) throw new Error("SQLITE_IMAGE_SOURCE_CLOSED");
    throwIfAborted(signal);
    const cached = this.#cache.get(key);
    if (cached !== undefined) return this.#lease(cached);

    let pending = this.#pending.get(key);
    if (pending === undefined) {
      const controller = new AbortController();
      const created: PendingRead = {
        controller,
        waiters: 0,
        settled: false,
        promise: Promise.resolve(null),
      };
      created.promise = this.#load(key, request, controller.signal).finally(
        () => {
          created.settled = true;
          if (this.#pending.get(key) === created) this.#pending.delete(key);
        },
      );
      pending = created;
      this.#pending.set(key, created);
    }

    pending.waiters += 1;
    let entry: CacheEntry | null;
    let received = false;
    try {
      entry = await abortable(pending.promise, signal);
      received = true;
    } finally {
      pending.waiters -= 1;
      if (pending.waiters === 0) {
        if (!pending.settled) {
          if (this.#pending.get(key) === pending) this.#pending.delete(key);
          pending.controller.abort();
        } else if (!received) this.#trim();
      }
    }
    if (this.#closed) {
      if (entry !== null) this.#evict(entry);
      throw new Error("SQLITE_IMAGE_SOURCE_CLOSED");
    }
    throwIfAborted(signal);
    return entry === null ? null : this.#lease(entry);
  }

  close(): void {
    this.#live?.close();
    if (this.#closed) return;
    this.#closed = true;
    for (const pending of this.#pending.values()) pending.controller.abort();
    this.#pending.clear();
    for (const entry of this.#cache.values()) this.#revoke(entry);
    this.#cache.clear();
    this.#unleased.clear();
    this.#unleasedBytes = 0;
  }

  async #load(
    key: string,
    request: ImageQuery,
    signal: AbortSignal,
  ): Promise<CacheEntry | null> {
    const result = await this.#limiter.run(signal, () =>
      this.#content.query(request, signal),
    );
    throwIfAborted(signal);
    if (result === undefined) throw abortError();
    if (result.kind === "failed") throw storageError(result.error);
    const asset = result.value as QueryMap["asset"];
    if (asset === null) return null;
    const blob = new Blob([toBlobPart(asset.bytes)], { type: asset.mime });
    throwIfAborted(signal);
    if (this.#closed) throw abortError();
    const entry: CacheEntry = {
      path: key,
      url: URL.createObjectURL(blob),
      bytes: asset.bytes.byteLength,
      leases: 0,
      revoked: false,
    };
    this.#cache.set(key, entry);
    this.#unleased.set(key, entry);
    this.#unleasedBytes += entry.bytes;
    return entry;
  }

  #lease(entry: CacheEntry): CardImageLease {
    if (entry.revoked || this.#closed)
      throw new Error("SQLITE_IMAGE_SOURCE_CLOSED");
    if (entry.leases === 0 && this.#unleased.delete(entry.path))
      this.#unleasedBytes -= entry.bytes;
    entry.leases += 1;
    let released = false;
    return Object.freeze({
      url: entry.url,
      release: () => {
        if (released) return;
        released = true;
        entry.leases -= 1;
        if (entry.leases === 0 && !entry.revoked) {
          this.#unleased.delete(entry.path);
          this.#unleased.set(entry.path, entry);
          this.#unleasedBytes += entry.bytes;
          this.#trim();
        }
      },
    });
  }

  #trim(): void {
    while (this.#unleasedBytes > MAXIMUM_UNLEASED_BYTES) {
      const oldest = this.#unleased.values().next().value;
      if (oldest === undefined) return;
      this.#evict(oldest);
    }
  }

  #evict(entry: CacheEntry): void {
    if (entry.revoked) return;
    if (this.#unleased.delete(entry.path)) this.#unleasedBytes -= entry.bytes;
    this.#cache.delete(entry.path);
    this.#revoke(entry);
  }

  #revoke(entry: CacheEntry): void {
    if (entry.revoked) return;
    entry.revoked = true;
    URL.revokeObjectURL(entry.url);
  }
}

function abortable<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(abortError());
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(abortError());
    signal.addEventListener("abort", abort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", abort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", abort);
        reject(error);
      },
    );
  });
}

function storageError(error: StorageFailure): Error {
  if (error.code === "OPERATION_CANCELLED") return abortError();
  return new Error(error.code, { cause: error });
}

function throwIfAborted(signal: AbortSignal): void {
  if (signal.aborted) throw abortError();
}

function abortError(): DOMException {
  return new DOMException("The operation was aborted.", "AbortError");
}
