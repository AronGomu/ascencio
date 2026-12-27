import { boundedMediaImage } from "./media-image-bounds.ts";
import type { CardImageLease } from "../../cards/images/index.ts";
import type {
  ContentQueries,
  ContentQuery,
  QueryMap,
} from "../../storage/index.ts";

type MediaQuery = Extract<ContentQuery, { kind: "asset" | "set-image" }>;

const MAX_ASSET_BYTES = 64 * 1024 * 1024;
const MAX_UNLEASED_BYTES = 64 * 1024 * 1024;
const MAX_CONCURRENT_READS = 16;
const POLL_BATCH_SIZE = 4;
const INITIAL_POLL_MS = 2_000;
const MAX_IDLE_POLL_MS = 30_000;
const REVALIDATE_ON_ACQUIRE_MS = 2_000;

/** Zero-copy view for Blob construction whenever the backing store is a plain ArrayBuffer. */
export function toBlobPart(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  if (bytes.buffer instanceof ArrayBuffer)
    return bytes as Uint8Array<ArrayBuffer>;
  return bytes.slice();
}

/** Bounded FIFO concurrency limiter with O(1) immediate eviction of aborted waiters. */
export class MediaReadLimiter {
  readonly #limit: number;
  #active = 0;
  readonly #waiting = new Set<() => void>();

  constructor(limit: number) {
    this.#limit = limit;
  }

  get queued(): number {
    return this.#waiting.size;
  }

  run<T>(signal: AbortSignal, task: () => Promise<T>): Promise<T | undefined> {
    if (signal.aborted) return Promise.resolve(undefined);
    if (this.#active < this.#limit) return this.#start(signal, task);
    return new Promise<T | undefined>((resolve, reject) => {
      const onAbort = () => {
        this.#waiting.delete(start);
        resolve(undefined);
      };
      const start = () => {
        signal.removeEventListener("abort", onAbort);
        if (signal.aborted) {
          this.#drain();
          resolve(undefined);
          return;
        }
        this.#start(signal, task).then(resolve, reject);
      };
      signal.addEventListener("abort", onAbort, { once: true });
      this.#waiting.add(start);
    });
  }

  async #start<T>(
    signal: AbortSignal,
    task: () => Promise<T>,
  ): Promise<T | undefined> {
    if (signal.aborted) return undefined;
    this.#active++;
    try {
      return await task();
    } finally {
      this.#active--;
      this.#drain();
    }
  }

  #drain(): void {
    while (this.#active < this.#limit && this.#waiting.size > 0) {
      const next = this.#waiting.values().next().value;
      if (!next) break;
      this.#waiting.delete(next);
      next();
    }
  }
}

interface Entry {
  readonly key: string;
  readonly request: MediaQuery;
  controller: AbortController;
  readonly listeners: Set<(url: string) => void>;
  pending: Promise<boolean> | null;
  url: string;
  cachedBlob: Blob | null;
  bytes: number;
  revision: string | null;
  owners: number;
  failures: number;
  nextCheck: number;
  lastChecked: number;
  unchangedChecks: number;
  checkedGeneration: number;
}

function isDocumentVisible(): boolean {
  return (
    typeof document === "undefined" || document.visibilityState !== "hidden"
  );
}

/**
 * Live optional media lease pool:
 * - 1-RTT ETag / 304 conditional fetches when `content.readMedia` is available.
 * - Bounded 64 MiB O(1) unleased LRU cache (active leases are never silently dropped).
 * - Immediate O(1) abort eviction from the concurrency queue.
 * - Visibility-gated, bounded, adaptive-backoff revalidation (zero hidden polling, no idle storm).
 * - Fast transient connection-drop recovery on both auto-retry and re-acquire.
 */
export class LiveMediaLeases {
  readonly #content: ContentQueries;
  readonly #limiter = new MediaReadLimiter(MAX_CONCURRENT_READS);
  readonly #entries = new Map<string, Entry>();
  readonly #activeOrder = new Set<Entry>();
  readonly #unleased = new Map<string, Entry>();
  #unleasedBytes = 0;
  #timer: ReturnType<typeof setTimeout> | null = null;
  #closed = false;
  #polling = false;
  #idleTicks = 0;
  #focusGeneration = 0;
  #listenersAttached = false;

  readonly #onVisibilityChange = () => {
    if (this.#closed) return;
    if (!isDocumentVisible()) {
      this.#clearTimer();
      return;
    }
    this.#triggerForegroundRevalidation();
  };

  readonly #onWindowFocus = () => {
    if (this.#closed || !isDocumentVisible()) return;
    this.#triggerForegroundRevalidation();
  };

  constructor(content: ContentQueries) {
    this.#content = content;
  }

  async acquire(
    key: string,
    request: MediaQuery,
    signal: AbortSignal,
  ): Promise<CardImageLease | null> {
    signal.throwIfAborted();
    if (this.#closed) throw new Error("SQLITE_IMAGE_SOURCE_CLOSED");

    let entry = this.#entries.get(key);
    let waitForPending: boolean;
    if (!entry) {
      entry = {
        key,
        request,
        controller: new AbortController(),
        listeners: new Set(),
        pending: null,
        url: "",
        cachedBlob: null,
        bytes: 0,
        revision: null,
        owners: 0,
        failures: 0,
        nextCheck: 0,
        lastChecked: 0,
        unchangedChecks: 0,
        checkedGeneration: this.#focusGeneration,
      };
      this.#entries.set(key, entry);
      this.#activate(entry);
      this.#startRefresh(entry);
      waitForPending = true;
    } else if (entry.owners === 0) {
      // Cache hit from the unleased LRU cache: mint a fresh blob URL synchronously with 0 RTT.
      this.#removeUnleased(entry);
      this.#activate(entry);
      if (!entry.url && entry.cachedBlob) {
        entry.url = URL.createObjectURL(entry.cachedBlob);
      }
      const stale =
        Date.now() - entry.lastChecked >= REVALIDATE_ON_ACQUIRE_MS ||
        entry.checkedGeneration !== this.#focusGeneration;
      if (stale && !entry.pending) {
        if (entry.controller.signal.aborted)
          entry.controller = new AbortController();
        this.#startRefresh(entry);
      }
      waitForPending = !entry.url && entry.pending !== null;
    } else {
      entry.owners++;
      // Dropped-connection recovery: if currently blank after a failure, retry immediately.
      if (!entry.url && !entry.pending && entry.failures > 0) {
        entry.nextCheck = 0;
        if (entry.controller.signal.aborted)
          entry.controller = new AbortController();
        this.#startRefresh(entry);
      }
      waitForPending = !entry.url && entry.pending !== null;
    }

    const current = entry;
    let released = false;
    const ownedListeners = new Set<(url: string) => void>();
    const release = () => {
      if (released) return;
      released = true;
      for (const listener of ownedListeners) current.listeners.delete(listener);
      ownedListeners.clear();
      current.owners--;
      if (current.owners === 0) {
        this.#activeOrder.delete(current);
        current.controller.abort();
        // Always revoke the live object URL when unleased so navigation/teardown leaves 0 live blob URLs,
        // while keeping the underlying Blob in the bounded 64 MiB LRU cache for 0-RTT re-acquires.
        if (current.url) {
          const previous = current.url;
          current.url = "";
          URL.revokeObjectURL(previous);
        }
        if (current.cachedBlob && !this.#closed) {
          this.#parkUnleased(current);
        } else {
          if (this.#entries.get(key) === current) this.#entries.delete(key);
          this.#replace(current, "", 0, null);
        }
        if (this.#activeOrder.size === 0) {
          this.#clearTimer();
          this.#detachListeners();
        }
      }
    };

    const abort = () => release();
    signal.addEventListener("abort", abort, { once: true });
    const cancelled = Promise.withResolvers<never>();
    const rejectAbort = () =>
      cancelled.reject(
        signal.reason ?? new DOMException("Aborted", "AbortError"),
      );
    signal.addEventListener("abort", rejectAbort, { once: true });
    try {
      if (waitForPending && current.pending)
        await Promise.race([current.pending, cancelled.promise]);
      signal.throwIfAborted();
      if (this.#closed) throw new Error("SQLITE_IMAGE_SOURCE_CLOSED");
      this.#schedule();
      return Object.freeze({
        get url() {
          return released ? "" : current.url;
        },
        subscribe(listener: (url: string) => void) {
          if (released) return () => {};
          ownedListeners.add(listener);
          current.listeners.add(listener);
          listener(current.url);
          return () => {
            ownedListeners.delete(listener);
            current.listeners.delete(listener);
          };
        },
        release,
      });
    } catch (error) {
      release();
      throw error;
    } finally {
      signal.removeEventListener("abort", abort);
      signal.removeEventListener("abort", rejectAbort);
    }
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#clearTimer();
    this.#detachListeners();
    for (const entry of this.#entries.values()) {
      entry.controller.abort();
      entry.listeners.clear();
      this.#replace(entry, "", 0, null);
    }
    this.#activeOrder.clear();
    this.#unleased.clear();
    this.#entries.clear();
    this.#unleasedBytes = 0;
  }

  #activate(entry: Entry): void {
    entry.owners = 1;
    this.#activeOrder.add(entry);
    this.#attachListeners();
  }

  #attachListeners(): void {
    if (this.#listenersAttached || this.#closed) return;
    this.#listenersAttached = true;
    if (typeof document !== "undefined")
      document.addEventListener("visibilitychange", this.#onVisibilityChange);
    if (typeof window !== "undefined")
      window.addEventListener("focus", this.#onWindowFocus);
  }

  #detachListeners(): void {
    if (!this.#listenersAttached) return;
    this.#listenersAttached = false;
    if (typeof document !== "undefined")
      document.removeEventListener(
        "visibilitychange",
        this.#onVisibilityChange,
      );
    if (typeof window !== "undefined")
      window.removeEventListener("focus", this.#onWindowFocus);
  }

  #clearTimer(): void {
    if (this.#timer !== null) {
      clearTimeout(this.#timer);
      this.#timer = null;
    }
  }

  #triggerForegroundRevalidation(): void {
    this.#focusGeneration++;
    this.#idleTicks = 0;
    for (const entry of this.#activeOrder) {
      entry.unchangedChecks = 0;
      entry.nextCheck = 0;
    }
    if (this.#activeOrder.size === 0 || this.#polling) return;
    this.#clearTimer();
    this.#timer = setTimeout(() => {
      this.#timer = null;
      void this.#poll();
    }, 50);
  }

  #parkUnleased(entry: Entry): void {
    if (this.#unleased.delete(entry.key)) this.#unleasedBytes -= entry.bytes;
    this.#unleased.set(entry.key, entry);
    this.#unleasedBytes += entry.bytes;
    this.#trimUnleased();
  }

  #removeUnleased(entry: Entry): void {
    if (this.#unleased.delete(entry.key)) this.#unleasedBytes -= entry.bytes;
  }

  #trimUnleased(): void {
    while (this.#unleasedBytes > MAX_UNLEASED_BYTES) {
      const oldest = this.#unleased.values().next().value;
      if (!oldest) return;
      this.#unleased.delete(oldest.key);
      this.#unleasedBytes -= oldest.bytes;
      if (this.#entries.get(oldest.key) === oldest)
        this.#entries.delete(oldest.key);
      this.#replace(oldest, "", 0, null);
    }
  }

  #schedule(): void {
    if (
      this.#closed ||
      this.#polling ||
      this.#timer !== null ||
      this.#activeOrder.size === 0 ||
      !isDocumentVisible()
    )
      return;
    const now = Date.now();
    let earliestRetry = Infinity;
    let earliestDue = Infinity;
    for (const entry of this.#activeOrder) {
      if (entry.failures > 0 && entry.nextCheck < earliestRetry)
        earliestRetry = entry.nextCheck;
      if (entry.nextCheck < earliestDue) earliestDue = entry.nextCheck;
    }
    if (earliestDue === Infinity) return;
    const idleDelay = Math.min(
      MAX_IDLE_POLL_MS,
      INITIAL_POLL_MS * 2 ** Math.min(4, this.#idleTicks),
    );
    const delay =
      earliestRetry < Infinity
        ? Math.max(50, earliestRetry - now)
        : Math.max(idleDelay, earliestDue - now);
    this.#timer = setTimeout(() => {
      this.#timer = null;
      void this.#poll();
    }, delay);
  }

  async #poll(): Promise<void> {
    if (this.#closed || !isDocumentVisible() || this.#activeOrder.size === 0)
      return;
    this.#polling = true;
    try {
      const now = Date.now();
      const retries: Entry[] = [];
      const due: Entry[] = [];
      for (const entry of this.#activeOrder) {
        if (entry.owners === 0 || entry.pending || entry.nextCheck > now)
          continue;
        if (entry.failures > 0) retries.push(entry);
        else due.push(entry);
      }
      const batch: Entry[] = [];
      for (const entry of retries) {
        if (batch.length >= POLL_BATCH_SIZE) break;
        batch.push(entry);
      }
      for (const entry of due) {
        if (batch.length >= POLL_BATCH_SIZE) break;
        batch.push(entry);
      }
      // Rotate polled entries to the back of #activeOrder for O(1) fair round-robin.
      for (const entry of batch) {
        if (this.#activeOrder.delete(entry)) this.#activeOrder.add(entry);
      }
      if (batch.length > 0) {
        const outcomes = await Promise.all(
          batch.map((entry) => {
            if (entry.controller.signal.aborted)
              entry.controller = new AbortController();
            return this.#startRefresh(entry);
          }),
        );
        if (outcomes.some(Boolean)) this.#idleTicks = 0;
        else if (retries.length === 0)
          this.#idleTicks = Math.min(4, this.#idleTicks + 1);
      }
    } finally {
      this.#polling = false;
      this.#schedule();
    }
  }

  #startRefresh(entry: Entry): Promise<boolean> {
    const signal = entry.controller.signal;
    const run = this.#limiter
      .run(signal, () => this.#refreshNow(entry, signal))
      .then((changed) => Boolean(changed))
      .finally(() => {
        if (entry.pending === run) entry.pending = null;
      });
    entry.pending = run;
    return run;
  }

  async #refreshNow(entry: Entry, signal: AbortSignal): Promise<boolean> {
    const generation = this.#focusGeneration;
    try {
      signal.throwIfAborted();
      if (this.#content.readMedia)
        return await this.#refreshConditional(entry, signal, generation);
      return await this.#refreshLegacy(entry, signal, generation);
    } catch {
      if (signal.aborted || this.#closed) return false;
      const hadUrl = entry.url !== "";
      // Preserve an already-loaded URL across transient disconnects when readMedia is used
      // (404/deleted returns "missing" instead of throwing); clear if blank or legacy fallback.
      if (!this.#content.readMedia) {
        entry.revision = null;
        this.#replace(entry, "", 0, null);
      }
      this.#backoff(entry, true);
      if (this.#activeOrder.size > 0 && !this.#polling) {
        this.#clearTimer();
        this.#schedule();
      }
      return !this.#content.readMedia && hadUrl;
    }
  }

  async #refreshConditional(
    entry: Entry,
    signal: AbortSignal,
    generation: number,
  ): Promise<boolean> {
    const outcome = await this.#content.readMedia!(
      entry.request,
      signal,
      entry.url ? entry.revision : null,
    );
    signal.throwIfAborted();
    if (this.#closed) return false;
    const now = Date.now();
    entry.checkedGeneration = generation;
    entry.lastChecked = now;

    if (outcome.kind === "not-modified") {
      entry.revision = outcome.revision || entry.revision;
      entry.failures = 0;
      entry.unchangedChecks++;
      entry.nextCheck = now + this.#unchangedDelay(entry);
      return false;
    }
    if (outcome.kind === "missing") {
      const changed = entry.url !== "";
      entry.revision = null;
      entry.unchangedChecks = 0;
      this.#replace(entry, "", 0, null);
      this.#backoff(entry, false);
      return changed;
    }
    const { asset, revision } = outcome;
    if (
      !boundedMediaImage(asset.bytes, asset.mime) ||
      asset.bytes.byteLength > MAX_ASSET_BYTES
    ) {
      const changed = entry.url !== "";
      entry.revision = null;
      entry.unchangedChecks = 0;
      this.#replace(entry, "", 0, null);
      this.#backoff(entry, false);
      return changed;
    }
    if (entry.url && revision !== null && revision === entry.revision) {
      entry.failures = 0;
      entry.unchangedChecks++;
      entry.nextCheck = now + this.#unchangedDelay(entry);
      return false;
    }
    const blob = new Blob([toBlobPart(asset.bytes)], { type: asset.mime });
    const url = URL.createObjectURL(blob);
    if (signal.aborted || this.#closed) {
      URL.revokeObjectURL(url);
      return false;
    }
    this.#replace(entry, url, asset.bytes.byteLength, blob);
    entry.revision = revision;
    entry.failures = 0;
    entry.unchangedChecks = 0;
    entry.nextCheck = now + INITIAL_POLL_MS;
    return true;
  }

  async #refreshLegacy(
    entry: Entry,
    signal: AbortSignal,
    generation: number,
  ): Promise<boolean> {
    const revision = await this.#content.mediaRevision!(entry.request, signal);
    signal.throwIfAborted();
    if (this.#closed) return false;
    const now = Date.now();
    entry.checkedGeneration = generation;
    entry.lastChecked = now;

    if (revision === null) {
      const changed = entry.url !== "";
      entry.revision = null;
      entry.unchangedChecks = 0;
      this.#replace(entry, "", 0, null);
      this.#backoff(entry, false);
      return changed;
    }
    if (revision === entry.revision && entry.url) {
      entry.failures = 0;
      entry.unchangedChecks++;
      entry.nextCheck = now + this.#unchangedDelay(entry);
      return false;
    }
    const result = await this.#content.query(entry.request, signal);
    signal.throwIfAborted();
    if (this.#closed) return false;
    if (result.kind === "failed") {
      this.#backoff(entry, true);
      return false;
    }
    const asset = result.value as QueryMap["asset"];
    if (
      !asset ||
      !boundedMediaImage(asset.bytes, asset.mime) ||
      asset.bytes.byteLength > MAX_ASSET_BYTES
    ) {
      const changed = entry.url !== "";
      this.#replace(entry, "", 0, null);
      entry.revision = null;
      entry.unchangedChecks = 0;
      this.#backoff(entry, false);
      return changed;
    }
    const blob = new Blob([toBlobPart(asset.bytes)], { type: asset.mime });
    const url = URL.createObjectURL(blob);
    if (signal.aborted || this.#closed) {
      URL.revokeObjectURL(url);
      return false;
    }
    this.#replace(entry, url, asset.bytes.byteLength, blob);
    entry.revision = revision;
    entry.failures = 0;
    entry.unchangedChecks = 0;
    entry.nextCheck = Date.now() + INITIAL_POLL_MS;
    return true;
  }

  #unchangedDelay(entry: Entry): number {
    return Math.min(
      MAX_IDLE_POLL_MS,
      INITIAL_POLL_MS * 2 ** Math.min(4, entry.unchangedChecks),
    );
  }

  #backoff(entry: Entry, transient: boolean): void {
    entry.failures = Math.min(4, entry.failures + 1);
    const delay = transient
      ? Math.min(8_000, 500 * 2 ** (entry.failures - 1))
      : Math.min(8_000, 1_000 * 2 ** Math.min(3, entry.failures));
    entry.nextCheck = Date.now() + delay;
  }

  #replace(entry: Entry, url: string, bytes: number, blob: Blob | null): void {
    const previous = entry.url;
    if (this.#unleased.has(entry.key))
      this.#unleasedBytes += bytes - entry.bytes;
    entry.url = url;
    entry.cachedBlob = blob;
    entry.bytes = bytes;
    if (previous !== url) {
      for (const listener of entry.listeners) listener(url);
      if (previous) URL.revokeObjectURL(previous);
    }
  }
}
