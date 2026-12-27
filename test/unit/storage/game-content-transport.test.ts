import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { describe, expect, it, vi } from "vitest";
import { cardCode } from "../../../src/cards/index.ts";
import type { CriticalSnapshot } from "../../../src/storage/contracts/critical-snapshot.ts";
import { createSnapshotCatalog } from "../../../src/storage/snapshot/snapshot-catalog.ts";
import { GameContentReader } from "../../../src/storage/transport/game-content-reader.ts";
import { loadGameContent } from "../../../src/storage/transport/load-game-content.ts";

const encoder = new TextEncoder();

function streamFromChunks(
  chunks: readonly Uint8Array[],
  failAfterChunks?: number,
): ReadableStream<Uint8Array> {
  let index = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (failAfterChunks !== undefined && index >= failAfterChunks) {
        controller.error(new TypeError("terminated"));
        return;
      }
      if (index >= chunks.length) {
        controller.close();
        return;
      }
      controller.enqueue(chunks[index]!);
      index += 1;
    },
  });
}

function minimalSnapshots(): readonly CriticalSnapshot[] {
  return [
    {
      schemaVersion: 1,
      compilerVersion: 1,
      manifest: {
        packageId: "duel-core",
        packageType: "duel-core",
        version: "1.1.0",
        schemaVersion: 1,
        dependencies: [],
        createdAt: "2026-10-01T00:00:00.000Z",
      },
      config: {
        coreVersion: [11, 0],
        wasmPath: "engine/ocgcore.sync.wasm",
        vendorManifestPath: "engine/vendor-manifest.json",
        strings: { system: {}, victory: {}, counter: {}, setname: {} },
      },
      cards: [],
      scripts: [],
      sets: [],
      decks: [],
      opponents: [],
      limits: [],
      stories: [],
      media: [],
    },
    {
      schemaVersion: 1,
      compilerVersion: 1,
      manifest: {
        packageId: "card-library",
        packageType: "card-library",
        version: "1.1.0",
        schemaVersion: 1,
        dependencies: [
          { packageId: "duel-core", requirement: "exact", version: "1.1.0" },
        ],
        createdAt: "2026-10-01T00:00:00.000Z",
      },
      config: {
        defaultLocale: "en",
        locales: ["en"],
        revisions: { babelCdb: "rev", cardScripts: "rev" },
        requiredScripts: { cards: ["c100.lua"], globals: ["utility.lua"] },
      },
      cards: [
        {
          definition: {
            code: cardCode(100),
            alias: 0,
            setcodes: [1, 2],
            type: 17,
            level: 4,
            attribute: 1,
            race: "1",
            attack: 1800,
            defense: 1200,
            lscale: 0,
            rscale: 0,
            linkMarker: 0,
            scope: 3,
          },
          texts: [
            {
              locale: "en",
              name: "Alpha Knight",
              description: "A test monster.",
              strings: [],
            },
          ],
        },
      ],
      scripts: [
        { name: "c100.lua", source: "-- card\n" },
        { name: "utility.lua", source: "-- util\n" },
      ],
      sets: [
        {
          id: "set-1",
          name: "Starter Set",
          releaseYear: 2026,
          imageAssetPath: "sets/set-1.jpg",
          cards: [],
        },
      ],
      decks: [],
      opponents: [],
      limits: [],
      stories: [],
      media: [
        {
          id: "sets/set-1.jpg",
          path: "media/sets/set-1.jpg",
          mime: "image/jpeg",
        },
      ],
    },
  ];
}

describe("GameContentReader retry and bounds", () => {
  it("retries mid-stream drops and truncated streams cleanly and returns verified bytes", async () => {
    const payload = encoder.encode("0123456789abcdef");
    let calls = 0;
    const mockFetch: typeof fetch = async () => {
      calls += 1;
      if (calls === 1) {
        // Drop mid-stream after first chunk
        return new Response(
          streamFromChunks([payload.subarray(0, 6), payload.subarray(6)], 1),
          {
            status: 200,
            headers: { "content-length": String(payload.byteLength) },
          },
        );
      }
      if (calls === 2) {
        // Silently truncated before Content-Length
        return new Response(streamFromChunks([payload.subarray(0, 8)]), {
          status: 200,
          headers: { "content-length": String(payload.byteLength) },
        });
      }
      return new Response(
        streamFromChunks([payload.subarray(0, 8), payload.subarray(8)]),
        {
          status: 200,
          headers: { "content-length": String(payload.byteLength) },
        },
      );
    };
    const reader = new GameContentReader("http://localhost/game-content/s/", {
      fetch: mockFetch,
      maxRetries: 3,
      baseRetryDelayMs: 1,
    });
    const bytes = await reader.read(
      "metadata.json",
      new AbortController().signal,
      payload.byteLength,
    );
    expect(calls).toBe(3);
    expect(bytes).toEqual(payload);
  });

  it("does not retry 404/410 responses or oversized payloads and honors AbortSignal", async () => {
    let calls = 0;
    const notFoundFetch: typeof fetch = async () => {
      calls += 1;
      return new Response(null, { status: 404 });
    };
    const reader404 = new GameContentReader(
      "http://localhost/game-content/s/",
      {
        fetch: notFoundFetch,
        maxRetries: 3,
        baseRetryDelayMs: 1,
      },
    );
    await expect(
      reader404.read("metadata.json", new AbortController().signal, 1024),
    ).rejects.toThrow("CONTENT_HTTP_404");
    expect(calls).toBe(1);

    let bigCalls = 0;
    const oversizedFetch: typeof fetch = async () => {
      bigCalls += 1;
      return new Response(streamFromChunks([new Uint8Array(64)]), {
        status: 200,
      });
    };
    const readerBig = new GameContentReader(
      "http://localhost/game-content/s/",
      {
        fetch: oversizedFetch,
        maxRetries: 3,
        baseRetryDelayMs: 1,
      },
    );
    await expect(
      readerBig.read("metadata.json", new AbortController().signal, 16),
    ).rejects.toThrow("CONTENT_TOO_LARGE");
    expect(bigCalls).toBe(1);

    // Abort during retry backoff stops immediately without firing another fetch.
    let abortCalls = 0;
    const controller = new AbortController();
    const flakyFetch: typeof fetch = async () => {
      abortCalls += 1;
      setTimeout(() => controller.abort(new Error("USER_CANCELLED")), 5);
      throw new TypeError("network reset");
    };
    const readerAbort = new GameContentReader(
      "http://localhost/game-content/s/",
      {
        fetch: flakyFetch,
        maxRetries: 3,
        baseRetryDelayMs: 500,
      },
    );
    await expect(
      readerAbort.read("metadata.json", controller.signal, 1024),
    ).rejects.toThrow("USER_CANCELLED");
    expect(abortCalls).toBe(1);
  });
});

describe("loadGameContent WebCrypto verification and fallback", () => {
  it("recovers from a dropped transfer and verifies digests with both WebCrypto and noble fallback", async () => {
    const snapshots = minimalSnapshots();
    const metadata = encoder.encode(JSON.stringify(snapshots));
    const engine = new Uint8Array([
      0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
    ]);
    const descriptor = {
      sessionId: "test-session",
      generation: 1,
      metadataBytes: metadata.byteLength,
      metadataSha256: bytesToHex(sha256(metadata)),
      engineBytes: engine.byteLength,
      engineSha256: bytesToHex(sha256(engine)),
      vendorManifest: '{"ok":true}',
      packages: snapshots.map((s) => {
        const bytes = encoder.encode(JSON.stringify(s));
        return {
          packageId: s.manifest.packageId,
          version: s.manifest.version,
          bytes: bytes.byteLength,
          sha256: bytesToHex(sha256(bytes)),
        };
      }),
    };

    let metadataAttempts = 0;
    const mockFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.endsWith("/metadata.json")) {
        metadataAttempts += 1;
        if (metadataAttempts === 1) {
          return new Response(
            streamFromChunks(
              [metadata.subarray(0, 32), metadata.subarray(32)],
              1,
            ),
            {
              status: 200,
              headers: { "content-length": String(metadata.byteLength) },
            },
          );
        }
        return new Response(metadata, {
          status: 200,
          headers: { "content-length": String(metadata.byteLength) },
        });
      }
      return new Response(engine, {
        status: 200,
        headers: { "content-length": String(engine.byteLength) },
      });
    };

    const reader = new GameContentReader("http://localhost/game-content/s/", {
      fetch: mockFetch,
      maxRetries: 2,
      baseRetryDelayMs: 1,
    });
    const loaded = await loadGameContent(
      reader,
      descriptor,
      new AbortController().signal,
    );
    expect(metadataAttempts).toBe(2);
    expect(loaded.snapshots).toHaveLength(2);
    expect(loaded.composition.identity).toMatch(/^[a-f0-9]{64}$/);

    // Verify noble fallback when crypto.subtle is unavailable
    const subtleSpy = vi
      .spyOn(globalThis.crypto, "subtle", "get")
      .mockReturnValue(undefined as unknown as SubtleCrypto);
    try {
      const fallbackLoaded = await loadGameContent(
        reader,
        descriptor,
        new AbortController().signal,
      );
      expect(fallbackLoaded.composition.identity).toBe(
        loaded.composition.identity,
      );
      await expect(
        loadGameContent(
          reader,
          { ...descriptor, metadataSha256: "0".repeat(64) },
          new AbortController().signal,
        ),
      ).rejects.toThrow("BASE_HASH_MISMATCH");
    } finally {
      subtleSpy.mockRestore();
    }
  });
});

describe("createSnapshotCatalog direct construction and media queries", () => {
  it("builds frozen card definitions, search index, and set-image lookups cleanly", async () => {
    const snapshots = minimalSnapshots();
    const assetReads: string[] = [];
    const catalog = createSnapshotCatalog(
      snapshots,
      async (packageId, mapping) => {
        assetReads.push(`${packageId}:${mapping.id}`);
        return { mime: mapping.mime, bytes: new Uint8Array([1, 2, 3]) };
      },
      new Map(),
      async (packageId, mapping) => `${packageId}:${mapping.path}:rev1`,
    );
    const signal = new AbortController().signal;
    const cards = await catalog.query(
      { kind: "cards", locale: "en", afterCode: 0, limit: 10 },
      signal,
    );
    expect(cards.kind).toBe("ok");
    if (cards.kind === "ok") {
      expect(cards.value).toHaveLength(1);
      expect(Object.isFrozen(cards.value[0])).toBe(true);
      expect(Object.isFrozen(cards.value[0]!.images)).toBe(true);
      expect(cards.value[0]!.name).toBe("Alpha Knight");
    }
    const search = await catalog.query(
      { kind: "card-search", locale: "en", prefix: "alpha", limit: 10 },
      signal,
    );
    expect(search).toEqual({ kind: "ok", value: [100] });
    const setImage = await catalog.query(
      { kind: "set-image", setId: "set-1" },
      signal,
    );
    expect(setImage.kind).toBe("ok");
    expect(assetReads).toEqual(["card-library:sets/set-1.jpg"]);
    const rev = await catalog.mediaRevision!(
      { kind: "set-image", setId: "set-1" },
      signal,
    );
    expect(rev).toBe("card-library:media/sets/set-1.jpg:rev1");
  });
});
