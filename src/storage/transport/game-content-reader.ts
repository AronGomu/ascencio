import { bytesToHex } from "@noble/hashes/utils.js";
import type { MediaMapping } from "../contracts/critical-snapshot.ts";
import type { PackageId } from "../contracts/package.ts";
import type { QueryMap } from "../contracts/storage-client.ts";

const DEFAULT_MAX_RETRIES = 3;
const DEFAULT_BASE_RETRY_DELAY_MS = 50;
const MAX_MEDIA_BYTES = 64 * 1024 * 1024;
const textEncoder = new TextEncoder();

export interface GameContentReaderOptions {
  readonly maxRetries?: number;
  readonly baseRetryDelayMs?: number;
  readonly fetch?: typeof fetch;
}

export type MediaReadResponse =
  | { readonly kind: "not-modified"; readonly revision: string }
  | {
      readonly kind: "asset";
      readonly asset: NonNullable<QueryMap["asset"]>;
      readonly revision: string | null;
    }
  | { readonly kind: "missing" };

class NonRetryableTransferError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "Error";
  }
}

function isRetryableStatus(status: number): boolean {
  return status === 408 || status === 429 || (status >= 500 && status < 600);
}

function waitWithAbort(delayMs: number, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  if (delayMs <= 0) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, delayMs);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function parseEtag(value: string | null): string | null {
  if (!value) return null;
  const trimmed = value.trim().replace(/^W\//, "");
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"'))
    return trimmed.slice(1, -1);
  return trimmed || null;
}

/** One bounded byte transport for Vite and the native content protocol. */
export class GameContentReader {
  readonly #base: URL;
  readonly #maxRetries: number;
  readonly #baseRetryDelayMs: number;
  readonly #fetch: typeof fetch;

  constructor(base: string, options: GameContentReaderOptions = {}) {
    this.#base = new URL(base, globalThis.location?.href);
    if (!this.#base.pathname.endsWith("/"))
      throw new Error("CONTENT_BASE_INVALID");
    this.#maxRetries =
      options.maxRetries !== undefined &&
      Number.isSafeInteger(options.maxRetries) &&
      options.maxRetries >= 0
        ? options.maxRetries
        : DEFAULT_MAX_RETRIES;
    this.#baseRetryDelayMs =
      options.baseRetryDelayMs !== undefined &&
      Number.isFinite(options.baseRetryDelayMs) &&
      options.baseRetryDelayMs >= 0
        ? options.baseRetryDelayMs
        : DEFAULT_BASE_RETRY_DELAY_MS;
    this.#fetch = options.fetch ?? globalThis.fetch.bind(globalThis);
  }

  async read(
    path: string,
    signal: AbortSignal,
    maximum: number,
  ): Promise<Uint8Array> {
    this.#assertValidPath(path);
    const url = new URL(path, this.#base);
    let lastError: unknown;
    for (let attempt = 0; attempt <= this.#maxRetries; attempt += 1) {
      signal.throwIfAborted();
      try {
        return await this.#readOnce(url, path, signal, maximum);
      } catch (error) {
        if (signal.aborted || error instanceof NonRetryableTransferError)
          throw error;
        lastError = error;
        if (attempt < this.#maxRetries) {
          await waitWithAbort(this.#baseRetryDelayMs * 2 ** attempt, signal);
        }
      }
    }
    throw lastError;
  }

  async #readOnce(
    url: URL,
    path: string,
    signal: AbortSignal,
    maximum: number,
  ): Promise<Uint8Array> {
    const response = await this.#fetch(url, {
      signal,
      cache: "no-store",
      credentials: "omit",
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      const message = `CONTENT_HTTP_${response.status}: ${path}`;
      throw isRetryableStatus(response.status)
        ? new Error(message)
        : new NonRetryableTransferError(message);
    }
    return this.#readBody(response, path, signal, maximum);
  }

  async json(
    path: string,
    signal: AbortSignal,
    maximum: number,
  ): Promise<unknown> {
    const bytes = await this.read(path, signal, maximum);
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  }

  async media(
    packageId: PackageId,
    mapping: MediaMapping,
    signal: AbortSignal,
  ): Promise<QueryMap["asset"]> {
    try {
      const bytes = await this.read(
        this.#mediaPath("media", packageId, mapping),
        signal,
        MAX_MEDIA_BYTES,
      );
      return { mime: mapping.mime, bytes };
    } catch (error) {
      if (signal.aborted) throw error;
      return null;
    }
  }

  async readMedia(
    packageId: PackageId,
    mapping: MediaMapping,
    signal: AbortSignal,
    ifNoneMatch?: string | null,
  ): Promise<MediaReadResponse> {
    const path = this.#mediaPath("media", packageId, mapping);
    this.#assertValidPath(path);
    const init: RequestInit = {
      signal,
      cache: "no-store",
      credentials: "omit",
    };
    if (ifNoneMatch) init.headers = { "If-None-Match": `"${ifNoneMatch}"` };
    const response = await this.#fetch(new URL(path, this.#base), init);
    if (response.status === 304) {
      await response.body?.cancel().catch(() => {});
      return {
        kind: "not-modified",
        revision: parseEtag(response.headers.get("etag")) ?? ifNoneMatch ?? "",
      };
    }
    if (response.status === 404) {
      await response.body?.cancel().catch(() => {});
      return { kind: "missing" };
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      throw new Error(`CONTENT_HTTP_${response.status}: ${path}`);
    }
    const bytes = await this.#readBody(response, path, signal, MAX_MEDIA_BYTES);
    return {
      kind: "asset",
      asset: { mime: mapping.mime, bytes },
      revision: parseEtag(response.headers.get("etag")),
    };
  }

  async revision(
    packageId: PackageId,
    mapping: MediaMapping,
    signal: AbortSignal,
  ): Promise<string | null> {
    const value = await this.json(
      this.#mediaPath("revision", packageId, mapping),
      signal,
      4096,
    );
    if (value === null || typeof value === "string") return value;
    throw new Error("MEDIA_REVISION_INVALID");
  }

  #assertValidPath(path: string): void {
    if (
      !/^[a-zA-Z0-9_/-]+(?:\.[a-z]+)?$/.test(path) ||
      path.startsWith("/") ||
      path.split("/").some((part) => !part || part === ".." || part === ".")
    )
      throw new Error("CONTENT_PATH_INVALID");
  }

  async #readBody(
    response: Response,
    path: string,
    signal: AbortSignal,
    maximum: number,
  ): Promise<Uint8Array> {
    const declared = response.headers.get("content-length");
    if (
      declared !== null &&
      (!/^\d+$/.test(declared) || Number(declared) > maximum)
    ) {
      await response.body?.cancel().catch(() => {});
      throw new NonRetryableTransferError(`CONTENT_TOO_LARGE: ${path}`);
    }
    const reader = response.body?.getReader();
    if (!reader)
      throw new NonRetryableTransferError(`CONTENT_BODY_MISSING: ${path}`);
    const encoding = response.headers.get("content-encoding");
    const exactLength =
      declared !== null &&
      (!encoding || encoding.trim().toLowerCase() === "identity")
        ? Number(declared)
        : null;
    let target: Uint8Array | null =
      exactLength !== null ? new Uint8Array(exactLength) : null;
    let chunks: Uint8Array[] | null = target === null ? [] : null;
    let total = 0;
    try {
      for (;;) {
        signal.throwIfAborted();
        const next = await reader.read();
        if (next.done) break;
        const chunk = next.value;
        const nextTotal = total + chunk.byteLength;
        if (nextTotal > maximum)
          throw new NonRetryableTransferError(`CONTENT_TOO_LARGE: ${path}`);
        if (target !== null && nextTotal <= exactLength!) {
          target.set(chunk, total);
        } else {
          if (chunks === null) {
            chunks = total > 0 ? [target!.subarray(0, total)] : [];
            target = null;
          }
          chunks.push(chunk);
        }
        total = nextTotal;
      }
    } catch (error) {
      await reader.cancel().catch(() => {});
      throw error;
    } finally {
      reader.releaseLock();
    }
    if (exactLength !== null && total < exactLength)
      throw new Error(`CONTENT_TRUNCATED: ${path}`);
    if (target !== null && total === exactLength) return target;
    if (chunks !== null && chunks.length === 1) {
      const single = chunks[0]!;
      if (
        single.byteOffset === 0 &&
        single.byteLength === single.buffer.byteLength &&
        single.buffer instanceof ArrayBuffer
      )
        return single;
    }
    const bytes = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks ?? []) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return bytes;
  }

  #mediaPath(
    kind: "media" | "revision",
    packageId: PackageId,
    mapping: MediaMapping,
  ): string {
    return `${kind}/${packageId}/${bytesToHex(textEncoder.encode(mapping.id))}`;
  }
}
