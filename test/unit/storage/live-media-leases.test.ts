import { afterEach, describe, expect, it, vi } from "vitest";
import { LiveMediaLeases } from "../../../src/shell/adapters/live-media-leases.ts";
import { SqliteImageLeasePool } from "../../../src/shell/adapters/sqlite-image-source.ts";
import { GameContentReader } from "../../../src/storage/transport/game-content-reader.ts";
import type { ContentQueries } from "../../../src/storage/index.ts";

const ONE_BY_ONE_PNG = new Uint8Array([
  137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82, 0, 0, 0, 1, 0,
  0, 0, 1,
]);

function paddedPng(totalBytes: number): Uint8Array {
  const bytes = new Uint8Array(Math.max(totalBytes, ONE_BY_ONE_PNG.byteLength));
  bytes.set(ONE_BY_ONE_PNG);
  return bytes;
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});
it("refreshes visible replacements and missing media without reloading gameplay or leaking URLs", async () => {
  vi.useFakeTimers();
  let revision: string | null = "one";
  let id = 0;
  const create = vi
    .spyOn(URL, "createObjectURL")
    .mockImplementation(() => `blob:${++id}`);
  const revoke = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
  const query = vi.fn(async () => ({
    kind: "ok",
    value:
      revision === null
        ? null
        : {
            mime: "image/png",
            bytes: ONE_BY_ONE_PNG,
          },
  }));
  const stat = vi.fn(async () => revision);
  const pool = new SqliteImageLeasePool({
    query,
    mediaRevision: stat,
  } as ContentQueries);
  const lease = await pool.acquire(
    "chapter-01:map",
    { kind: "asset", packageId: "chapter-01", path: "map.png" },
    new AbortController().signal,
  );
  expect(lease?.subscribe).toBeTypeOf("function");
  const seen: string[] = [];
  const unsubscribe = lease!.subscribe!((url) => seen.push(url));
  expect(lease?.url).toBe("blob:1");
  revision = "two";
  await vi.advanceTimersByTimeAsync(2500);
  expect(lease?.url).toBe("blob:2");
  expect(revoke).toHaveBeenCalledWith("blob:1");
  revision = null;
  await vi.advanceTimersByTimeAsync(2500);
  expect(lease?.url).toBe("");
  revision = "corrected";
  await vi.advanceTimersByTimeAsync(10000);
  expect(lease?.url).toBe("blob:3");
  expect(seen).toEqual(["blob:1", "blob:2", "", "blob:3"]);
  unsubscribe();
  lease?.release();
  pool.close();
  const calls = stat.mock.calls.length;
  await vi.advanceTimersByTimeAsync(20000);
  expect(stat).toHaveBeenCalledTimes(calls);
  expect(create).toHaveBeenCalledTimes(3);
  expect(revoke).toHaveBeenCalledTimes(3);
});

describe("LiveMediaLeases 1-RTT ETag, LRU cache, scale, abort, idle & recovery", () => {
  it("uses 1-RTT readMedia with If-None-Match 304 and skips mediaRevision", async () => {
    vi.useFakeTimers();
    let id = 0;
    const create = vi
      .spyOn(URL, "createObjectURL")
      .mockImplementation(() => `blob:${++id}`);
    const revoke = vi
      .spyOn(URL, "revokeObjectURL")
      .mockImplementation(() => {});
    let revision: string | null = "rev-1";
    const mediaRevision = vi.fn(async () => revision);
    const readMedia = vi.fn(
      async (
        _request: unknown,
        _signal: AbortSignal,
        ifNoneMatch?: string | null,
      ) => {
        if (revision === null) return { kind: "missing" as const };
        if (ifNoneMatch === revision)
          return { kind: "not-modified" as const, revision };
        return {
          kind: "asset" as const,
          asset: { mime: "image/png", bytes: ONE_BY_ONE_PNG },
          revision,
        };
      },
    );
    const pool = new LiveMediaLeases({
      query: vi.fn(),
      mediaRevision,
      readMedia,
    } as unknown as ContentQueries);

    const lease = await pool.acquire(
      "card:1",
      { kind: "asset", packageId: "card-library", path: "cards/full/1.jpg" },
      new AbortController().signal,
    );
    expect(lease?.url).toBe("blob:1");
    expect(mediaRevision).not.toHaveBeenCalled();
    expect(readMedia).toHaveBeenCalledTimes(1);
    expect(readMedia.mock.calls[0]![2]).toBeNull();

    // Unchanged check sends If-None-Match -> 304, no Blob recreate/revoke.
    await vi.advanceTimersByTimeAsync(2100);
    expect(readMedia).toHaveBeenCalledTimes(2);
    expect(readMedia.mock.calls[1]![2]).toBe("rev-1");
    expect(create).toHaveBeenCalledTimes(1);
    expect(revoke).not.toHaveBeenCalled();

    // Live replacement updates URL on next adaptive tick.
    revision = "rev-2";
    await vi.advanceTimersByTimeAsync(4100);
    expect(lease?.url).toBe("blob:2");
    expect(revoke).toHaveBeenCalledWith("blob:1");

    lease?.release();
    pool.close();
    expect(revoke).toHaveBeenCalledTimes(2);
  });

  it("retains released blobs in a 64 MiB LRU cache and revalidates stale entries in background", async () => {
    vi.useFakeTimers();
    let id = 0;
    const create = vi
      .spyOn(URL, "createObjectURL")
      .mockImplementation(() => `blob:${++id}`);
    const revoke = vi
      .spyOn(URL, "revokeObjectURL")
      .mockImplementation(() => {});
    const revisions = new Map<string, string>([
      ["cards/full/1.jpg", "r1"],
      ["cards/full/2.jpg", "r2"],
      ["cards/full/3.jpg", "r3"],
    ]);
    const sizes = new Map<string, number>([
      ["cards/full/1.jpg", 36 * 1024 * 1024],
      ["cards/full/2.jpg", 36 * 1024 * 1024],
      ["cards/full/3.jpg", 1024],
    ]);
    const readMedia = vi.fn(
      async (
        request: { kind: "asset"; path: string },
        _signal: AbortSignal,
        ifNoneMatch?: string | null,
      ) => {
        const rev = revisions.get(request.path) ?? "r";
        if (ifNoneMatch === rev)
          return { kind: "not-modified" as const, revision: rev };
        return {
          kind: "asset" as const,
          asset: {
            mime: "image/png",
            bytes: paddedPng(sizes.get(request.path) ?? 64),
          },
          revision: rev,
        };
      },
    );
    const pool = new LiveMediaLeases({
      query: vi.fn(),
      readMedia,
    } as unknown as ContentQueries);

    // 10 rapid hover cycles between A and B (20 acquires): only 2 fetches and 0 live URLs after release!
    for (let i = 0; i < 20; i++) {
      const n = i % 2 === 0 ? 1 : 3;
      const path = `cards/full/${n}.jpg`;
      const lease = await pool.acquire(
        `card:${n}`,
        { kind: "asset", packageId: "card-library", path },
        new AbortController().signal,
      );
      expect(lease?.url).toMatch(/^blob:/);
      lease?.release();
    }
    expect(readMedia).toHaveBeenCalledTimes(2);
    expect(create).toHaveBeenCalledTimes(20);
    expect(revoke).toHaveBeenCalledTimes(20);

    // Evicts oldest unleased entry when exceeding 64 MiB budget:
    // card:1 (36 MiB) is older than card:3 (1 KiB); adding card:2 (36 MiB) evicts card:1!
    const lease2 = await pool.acquire(
      "card:2",
      { kind: "asset", packageId: "card-library", path: "cards/full/2.jpg" },
      new AbortController().signal,
    );
    lease2?.release();
    expect(readMedia).toHaveBeenCalledTimes(3);
    expect(revoke).toHaveBeenCalledTimes(21);

    // Stale unleased re-acquire of still-cached card:3 returns cached blob immediately
    // without waiting for background revalidation.
    revisions.set("cards/full/3.jpg", "r3-edited");
    const deferredRefresh = Promise.withResolvers<{
      readonly kind: "asset";
      readonly asset: { readonly mime: string; readonly bytes: Uint8Array };
      readonly revision: string;
    }>();
    readMedia.mockImplementationOnce(() => deferredRefresh.promise);
    await vi.advanceTimersByTimeAsync(2500);
    const seen: string[] = [];
    const lease3 = await pool.acquire(
      "card:3",
      { kind: "asset", packageId: "card-library", path: "cards/full/3.jpg" },
      new AbortController().signal,
    );
    const cachedUrl = lease3!.url;
    expect(cachedUrl).toMatch(/^blob:/);
    lease3?.subscribe?.((u) => seen.push(u));
    deferredRefresh.resolve({
      kind: "asset",
      asset: { mime: "image/png", bytes: paddedPng(1024) },
      revision: "r3-edited",
    });
    await vi.waitFor(() => expect(lease3?.url).not.toBe(cachedUrl));
    expect(seen).toEqual([cachedUrl, lease3!.url]);
    lease3?.release();

    // Re-acquiring evicted card:1 must re-fetch from transport, proving LRU eviction worked.
    const lease1Again = await pool.acquire(
      "card:1",
      { kind: "asset", packageId: "card-library", path: "cards/full/1.jpg" },
      new AbortController().signal,
    );
    expect(readMedia).toHaveBeenCalledTimes(5);
    lease1Again?.release();
    pool.close();
  });

  it("supports >128 concurrent leases without silent null failures", async () => {
    let id = 0;
    vi.spyOn(URL, "createObjectURL").mockImplementation(() => `blob:${++id}`);
    const revoke = vi
      .spyOn(URL, "revokeObjectURL")
      .mockImplementation(() => {});
    const pool = new LiveMediaLeases({
      query: vi.fn(),
      readMedia: async () => ({
        kind: "asset",
        asset: { mime: "image/png", bytes: ONE_BY_ONE_PNG },
        revision: "v1",
      }),
    } as unknown as ContentQueries);

    const leases = await Promise.all(
      Array.from({ length: 200 }, (_, idx) =>
        pool.acquire(
          `card:${idx}`,
          {
            kind: "asset",
            packageId: "card-library",
            path: `cards/cropped/${idx + 1}.jpg`,
          },
          new AbortController().signal,
        ),
      ),
    );
    expect(leases.every((lease) => lease !== null && lease.url !== "")).toBe(
      true,
    );
    for (const lease of leases) lease?.release();
    pool.close();
    expect(revoke).toHaveBeenCalledTimes(200);
  });

  it("evicts aborted entries from the concurrency queue before they start", async () => {
    let id = 0;
    vi.spyOn(URL, "createObjectURL").mockImplementation(() => `blob:${++id}`);
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
    const pending: Array<{
      resolve: (value: {
        kind: "asset";
        asset: { mime: string; bytes: Uint8Array };
        revision: string;
      }) => void;
    }> = [];
    const readMedia = vi.fn(
      () =>
        new Promise<{
          kind: "asset";
          asset: { mime: string; bytes: Uint8Array };
          revision: string;
        }>((resolve) => {
          pending.push({ resolve });
        }),
    );
    const pool = new LiveMediaLeases({
      query: vi.fn(),
      readMedia,
    } as unknown as ContentQueries);

    const controllers = Array.from({ length: 40 }, () => new AbortController());
    const acquires = controllers.map((controller, idx) =>
      pool.acquire(
        `card:${idx}`,
        {
          kind: "asset",
          packageId: "card-library",
          path: `cards/full/${idx + 1}.jpg`,
        },
        controller.signal,
      ),
    );

    // First 16 start immediately; remaining 24 wait in the limiter queue.
    expect(readMedia).toHaveBeenCalledTimes(16);

    // Abort 20 queued entries (indices 16..35) before the first 16 finish.
    for (let i = 16; i < 36; i++) controllers[i]!.abort();
    await Promise.all(
      acquires
        .slice(16, 36)
        .map((promise) =>
          expect(promise).rejects.toMatchObject({ name: "AbortError" }),
        ),
    );

    // Resolve the 16 in-flight reads; only the 4 surviving queued entries (36..39) should start!
    for (const item of pending.splice(0))
      item.resolve({
        kind: "asset",
        asset: { mime: "image/png", bytes: ONE_BY_ONE_PNG },
        revision: "v1",
      });
    await vi.waitFor(() => expect(pending).toHaveLength(4));
    expect(readMedia).toHaveBeenCalledTimes(20);
    for (const item of pending.splice(0))
      item.resolve({
        kind: "asset",
        asset: { mime: "image/png", bytes: ONE_BY_ONE_PNG },
        revision: "v1",
      });

    const surviving = await Promise.all([
      ...acquires.slice(0, 16),
      ...acquires.slice(36),
    ]);
    expect(surviving.every((l) => l && l.url.startsWith("blob:"))).toBe(true);
    for (const l of surviving) l?.release();
    pool.close();
  });

  it("recovers from transient connection drops via fast retry and immediate re-acquire", async () => {
    vi.useFakeTimers();
    let id = 0;
    vi.spyOn(URL, "createObjectURL").mockImplementation(() => `blob:${++id}`);
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
    let dropped = true;
    const readMedia = vi.fn(async () => {
      if (dropped) throw new TypeError("Failed to fetch");
      return {
        kind: "asset" as const,
        asset: { mime: "image/png", bytes: ONE_BY_ONE_PNG },
        revision: "v1",
      };
    });
    const pool = new LiveMediaLeases({
      query: vi.fn(),
      readMedia,
    } as unknown as ContentQueries);
    const req = {
      kind: "asset" as const,
      packageId: "card-library" as const,
      path: "cards/full/1.jpg",
    };

    // Case A: Auto-retry recovers in 500 ms while mounted.
    const leaseA = await pool.acquire(
      "card:1",
      req,
      new AbortController().signal,
    );
    expect(leaseA?.url).toBe("");
    dropped = false;
    await vi.advanceTimersByTimeAsync(550);
    expect(leaseA?.url).toBe("blob:1");
    leaseA?.release();

    // Case B: Immediate recovery on re-acquire while existing lease is still blank.
    dropped = true;
    const req2 = {
      kind: "asset" as const,
      packageId: "card-library" as const,
      path: "cards/full/2.jpg",
    };
    const leaseB1 = await pool.acquire(
      "card:2",
      req2,
      new AbortController().signal,
    );
    expect(leaseB1?.url).toBe("");
    dropped = false;
    const leaseB2 = await pool.acquire(
      "card:2",
      req2,
      new AbortController().signal,
    );
    expect(leaseB2?.url).toBe("blob:2");
    expect(leaseB1?.url).toBe("blob:2");
    leaseB2?.release();
    leaseB1?.release();
    pool.close();
  });

  it("eliminates idle polling storm across 120 visible tiles and pauses when hidden", async () => {
    vi.useFakeTimers();
    let id = 0;
    vi.spyOn(URL, "createObjectURL").mockImplementation(() => `blob:${++id}`);
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
    const readMedia = vi.fn(
      async (
        _request: unknown,
        _signal: AbortSignal,
        ifNoneMatch?: string | null,
      ) =>
        ifNoneMatch === "v1"
          ? { kind: "not-modified" as const, revision: "v1" }
          : {
              kind: "asset" as const,
              asset: { mime: "image/png", bytes: ONE_BY_ONE_PNG },
              revision: "v1",
            },
    );
    const pool = new LiveMediaLeases({
      query: vi.fn(),
      readMedia,
    } as unknown as ContentQueries);

    const leases = await Promise.all(
      Array.from({ length: 120 }, (_, idx) =>
        pool.acquire(
          `card:${idx}`,
          {
            kind: "asset",
            packageId: "card-library",
            path: `cards/cropped/${idx + 1}.jpg`,
          },
          new AbortController().signal,
        ),
      ),
    );
    expect(readMedia).toHaveBeenCalledTimes(120);
    readMedia.mockClear();

    // Over 6 seconds idle, bounded batch + adaptive backoff fires <= 8 checks (not 240+!).
    await vi.advanceTimersByTimeAsync(6000);
    expect(readMedia.mock.calls.length).toBeLessThanOrEqual(8);
    expect(readMedia.mock.calls.length).toBeGreaterThan(0);

    // Over a full additional minute idle, steady-state stays <= 16 checks.
    readMedia.mockClear();
    await vi.advanceTimersByTimeAsync(60000);
    expect(readMedia.mock.calls.length).toBeLessThanOrEqual(16);

    // When document is hidden, 0 requests fire.
    const fakeDoc = {
      visibilityState: "hidden",
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    };
    const originalDoc = globalThis.document;
    Object.defineProperty(globalThis, "document", {
      value: fakeDoc,
      configurable: true,
      writable: true,
    });
    try {
      readMedia.mockClear();
      await vi.advanceTimersByTimeAsync(60000);
      expect(readMedia).not.toHaveBeenCalled();
    } finally {
      Object.defineProperty(globalThis, "document", {
        value: originalDoc,
        configurable: true,
        writable: true,
      });
    }

    for (const lease of leases) lease?.release();
    pool.close();
  });

  it("GameContentReader.readMedia parses ETag, sends If-None-Match, handles 304/404 and throws on 5xx", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch");
    const reader = new GameContentReader("http://127.0.0.1/game-content/s1/");
    const mapping = {
      id: "cards/full/1.jpg",
      path: "cards/1/artwork.jpg",
      mime: "image/jpeg",
    };

    fetchMock.mockResolvedValueOnce(
      new Response(ONE_BY_ONE_PNG, {
        status: 200,
        headers: { ETag: '"100:200:300"' },
      }),
    );
    const first = await reader.readMedia(
      "card-library",
      mapping,
      new AbortController().signal,
    );
    expect(first).toEqual({
      kind: "asset",
      asset: { mime: "image/jpeg", bytes: ONE_BY_ONE_PNG },
      revision: "100:200:300",
    });

    fetchMock.mockResolvedValueOnce(
      new Response(null, { status: 304, headers: { ETag: 'W/"100:200:300"' } }),
    );
    const second = await reader.readMedia(
      "card-library",
      mapping,
      new AbortController().signal,
      "100:200:300",
    );
    expect(second).toEqual({ kind: "not-modified", revision: "100:200:300" });
    expect(fetchMock.mock.calls[1]![1]?.headers).toEqual({
      "If-None-Match": '"100:200:300"',
    });

    fetchMock.mockResolvedValueOnce(new Response(null, { status: 404 }));
    const missing = await reader.readMedia(
      "card-library",
      mapping,
      new AbortController().signal,
      "100:200:300",
    );
    expect(missing).toEqual({ kind: "missing" });

    fetchMock.mockResolvedValueOnce(new Response(null, { status: 503 }));
    await expect(
      reader.readMedia("card-library", mapping, new AbortController().signal),
    ).rejects.toThrow("CONTENT_HTTP_503");
  });
});
