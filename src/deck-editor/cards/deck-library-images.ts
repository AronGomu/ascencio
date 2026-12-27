import {
  cardCode,
  type CardCode,
  type CardImageVariant,
} from "../../cards/index.ts";
import type {
  CardImageLease,
  CardImageSource,
} from "../../cards/images/index.ts";

interface LibraryImage {
  readonly key: string;
  readonly code: CardCode;
  readonly variant: CardImageVariant;
  readonly source: CardImageSource;
  readonly controller: AbortController;
  lease: CardImageLease | null;
  unsubscribe?: (() => void) | undefined;
}

const STREAM_BATCH_SIZE = 32;
const STREAM_MAX_DELAY_MS = 80;

function sameNumberList(
  left: readonly number[] | null,
  right: readonly number[],
): boolean {
  if (left === right) return true;
  if (left === null || left.length !== right.length) return false;
  for (let i = 0; i < left.length; i++) {
    if (left[i] !== right[i]) return false;
  }
  return true;
}

/** Own only library covers and the selected deck's crop/full presentation leases. */
export function createDeckLibraryImages(
  changed: (urls: ReadonlyMap<string, string>) => void,
  failed: (error: unknown) => void,
) {
  const entries = new Map<string, LibraryImage>();
  const backingUrls = new Map<string, string>();
  let queue: LibraryImage[] = [];
  let queueHead = 0;
  let active = 0;
  let disposed = false;
  let currentSource: CardImageSource | null = null;
  let lastCovers: readonly number[] | null = null;
  let lastSelected: readonly number[] | null = null;
  let dirtyCount = 0;
  let rafId: number | null = null;
  let timerId: ReturnType<typeof setTimeout> | null = null;
  let microtaskScheduled = false;

  function cancelScheduledPublish(): void {
    if (rafId !== null && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(rafId);
    }
    rafId = null;
    if (timerId !== null) {
      clearTimeout(timerId);
      timerId = null;
    }
    microtaskScheduled = false;
  }

  function flushNow(): void {
    cancelScheduledPublish();
    if (disposed) return;
    dirtyCount = 0;
    changed(new Map(backingUrls));
  }

  function scheduleMicrotaskFlush(): void {
    if (disposed || microtaskScheduled) return;
    if (rafId !== null && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(rafId);
      rafId = null;
    }
    if (timerId !== null) {
      clearTimeout(timerId);
      timerId = null;
    }
    microtaskScheduled = true;
    queueMicrotask(() => {
      if (!microtaskScheduled) return;
      microtaskScheduled = false;
      if (!disposed && dirtyCount > 0) flushNow();
    });
  }

  function scheduleFrameFlush(): void {
    if (disposed || microtaskScheduled || rafId !== null) return;
    if (typeof requestAnimationFrame === "function") {
      rafId = requestAnimationFrame(() => {
        rafId = null;
        if (!disposed && dirtyCount > 0) flushNow();
      });
    } else {
      scheduleMicrotaskFlush();
    }
  }

  function schedulePublish(): void {
    if (disposed || dirtyCount === 0) return;
    if (active === 0 && queueHead >= queue.length) {
      scheduleMicrotaskFlush();
      return;
    }
    if (dirtyCount >= STREAM_BATCH_SIZE) {
      if (timerId !== null) {
        clearTimeout(timerId);
        timerId = null;
      }
      scheduleFrameFlush();
      return;
    }
    if (microtaskScheduled || rafId !== null || timerId !== null) return;
    timerId = setTimeout(() => {
      timerId = null;
      if (!disposed && dirtyCount > 0) scheduleFrameFlush();
    }, STREAM_MAX_DELAY_MS);
  }

  function setUrl(key: string, url: string): boolean {
    if (backingUrls.get(key) === url) return false;
    backingUrls.set(key, url);
    dirtyCount++;
    return true;
  }

  function release(entry: LibraryImage): void {
    entry.controller.abort();
    entry.unsubscribe?.();
    entry.lease?.release();
    entry.lease = null;
  }

  async function acquire(entry: LibraryImage): Promise<void> {
    try {
      const lease = await entry.source.acquire(
        entry.code,
        entry.variant,
        entry.controller.signal,
      );
      if (
        disposed ||
        entry.controller.signal.aborted ||
        entries.get(entry.key) !== entry
      )
        lease?.release();
      else {
        entry.lease = lease;
        if (lease !== null) {
          let subscribing = true;
          entry.unsubscribe = lease.subscribe?.((url) => {
            if (
              disposed ||
              entry.controller.signal.aborted ||
              entries.get(entry.key) !== entry
            )
              return;
            if (subscribing) return;
            const nextUrl =
              typeof url === "string" ? url : (entry.lease?.url ?? "");
            if (setUrl(entry.key, nextUrl)) schedulePublish();
          });
          subscribing = false;
          setUrl(entry.key, lease.url);
        }
      }
    } catch (error) {
      if (
        !disposed &&
        !entry.controller.signal.aborted &&
        entries.get(entry.key) === entry
      )
        failed(error);
    } finally {
      active--;
      pump();
      if (dirtyCount > 0) schedulePublish();
    }
  }

  function pump(): void {
    while (!disposed && active < 4 && queueHead < queue.length) {
      const entry = queue[queueHead++]!;
      active++;
      void acquire(entry);
    }
    if (queueHead >= queue.length) {
      queue = [];
      queueHead = 0;
    } else if (queueHead > 64) {
      queue = queue.slice(queueHead);
      queueHead = 0;
    }
  }

  return {
    synchronize(
      source: CardImageSource | null,
      covers: readonly number[],
      selected: readonly number[],
    ): void {
      if (disposed) return;
      if (
        source === currentSource &&
        sameNumberList(lastCovers, covers) &&
        sameNumberList(lastSelected, selected)
      )
        return;
      lastCovers = covers;
      lastSelected = selected;
      const wanted = new Map<
        string,
        { code: CardCode; variant: CardImageVariant }
      >();
      if (source !== null) {
        for (let i = 0; i < covers.length; i++) {
          const code = covers[i]!;
          const key = `${code}:cropped`;
          if (!wanted.has(key))
            wanted.set(key, { code: cardCode(code), variant: "cropped" });
        }
        for (let i = 0; i < selected.length; i++) {
          const code = selected[i]!;
          const croppedKey = `${code}:cropped`;
          if (!wanted.has(croppedKey))
            wanted.set(croppedKey, {
              code: cardCode(code),
              variant: "cropped",
            });
        }
        for (let i = 0; i < selected.length; i++) {
          const code = selected[i]!;
          const fullKey = `${code}:full`;
          if (!wanted.has(fullKey))
            wanted.set(fullKey, { code: cardCode(code), variant: "full" });
        }
      }
      let removedAny = false;
      let removedUrl = false;
      for (const [key, entry] of entries) {
        if (source !== currentSource || !wanted.has(key)) {
          entries.delete(key);
          if (backingUrls.delete(key)) removedUrl = true;
          release(entry);
          removedAny = true;
        }
      }
      if (removedAny && queueHead < queue.length) {
        const retained: LibraryImage[] = [];
        for (let i = queueHead; i < queue.length; i++) {
          const entry = queue[i]!;
          if (entries.get(entry.key) === entry) retained.push(entry);
        }
        queue = retained;
        queueHead = 0;
      }
      currentSource = source;
      if (removedUrl) flushNow();
      if (source !== null) {
        for (const [key, value] of wanted) {
          if (entries.has(key)) continue;
          const entry: LibraryImage = {
            key,
            ...value,
            source,
            controller: new AbortController(),
            lease: null,
          };
          entries.set(key, entry);
          queue.push(entry);
        }
      }
      pump();
    },
    dispose(): void {
      if (disposed) return;
      disposed = true;
      cancelScheduledPublish();
      for (const entry of entries.values()) release(entry);
      entries.clear();
      backingUrls.clear();
      queue = [];
      queueHead = 0;
      lastCovers = null;
      lastSelected = null;
      dirtyCount = 0;
    },
  };
}
