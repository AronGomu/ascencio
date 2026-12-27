import { createHash } from "node:crypto";
import { open, readFile, realpath } from "node:fs/promises";
import path from "node:path";
import type { Plugin } from "vite";
import type {
  CriticalRelease,
  CriticalResource,
  MediaMapping,
} from "../../src/storage/contracts/critical-snapshot.ts";
import { parseContentDescriptor } from "../../src/storage/transport/content-descriptor.ts";

const FIXED_PACKAGES = ["duel-core", "card-library", "freeplay", "chapter-01"];
const MAX_CRITICAL = 128 * 1024 * 1024;
const MAX_MEDIA = 64 * 1024 * 1024;

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
function resource(value: unknown): CriticalResource {
  if (
    !record(value) ||
    typeof value.path !== "string" ||
    !safePath(value.path) ||
    typeof value.bytes !== "number" ||
    !Number.isSafeInteger(value.bytes) ||
    value.bytes <= 0 ||
    value.bytes > MAX_CRITICAL ||
    typeof value.sha256 !== "string" ||
    !/^[a-f0-9]{64}$/.test(value.sha256)
  )
    throw new Error("BROWSER_CONTENT_RELEASE_INVALID");
  return { path: value.path, bytes: value.bytes, sha256: value.sha256 };
}
function release(value: unknown): CriticalRelease {
  if (
    !record(value) ||
    value.schemaVersion !== 1 ||
    value.compilerVersion !== 1 ||
    !Array.isArray(value.packages) ||
    value.packages.length > 64 ||
    !Array.isArray(value.engine) ||
    value.engine.length !== 2
  )
    throw new Error("BROWSER_CONTENT_RELEASE_INVALID");
  const packages = value.packages.map((pack: unknown) => {
    if (
      !record(pack) ||
      typeof pack.packageId !== "string" ||
      typeof pack.version !== "string"
    )
      throw new Error("BROWSER_CONTENT_RELEASE_INVALID");
    return {
      ...resource(pack),
      packageId: pack.packageId,
      version: pack.version,
    };
  });
  if (new Set(packages.map((pack) => pack.packageId)).size !== packages.length)
    throw new Error("BROWSER_CONTENT_RELEASE_INVALID");
  return {
    schemaVersion: 1,
    compilerVersion: 1,
    packages,
    engine: value.engine.map(resource),
  };
}
function safePath(value: string): boolean {
  return (
    value.length > 0 &&
    value.length <= 1024 &&
    !/[\\:\0]/.test(value) &&
    value
      .split("/")
      .every((part) => part !== "" && part !== "." && part !== "..")
  );
}
function within(file: string, root: string): boolean {
  const relative = path.relative(root, file);
  return (
    relative !== ".." &&
    !relative.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(relative)
  );
}
async function boundedFile(file: string, maximum: number): Promise<Buffer> {
  const handle = await open(file, "r");
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > maximum)
      throw new Error("BROWSER_CONTENT_TOO_LARGE");
    const bytes = Buffer.allocUnsafe(stat.size + 1);
    let size = 0;
    while (size < bytes.length) {
      const read = await handle.read(bytes, size, bytes.length - size, null);
      if (read.bytesRead === 0) break;
      size += read.bytesRead;
    }
    if (size !== stat.size) throw new Error("BROWSER_CONTENT_CHANGED");
    return bytes.subarray(0, size);
  } finally {
    await handle.close();
  }
}

async function readVerifiedInto(
  file: string,
  item: CriticalResource,
  maximum: number,
  target: Buffer,
  offset: number,
): Promise<Buffer> {
  if (item.bytes > maximum) throw new Error("BROWSER_CONTENT_TOO_LARGE");
  const handle = await open(file, "r");
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > maximum)
      throw new Error("BROWSER_CONTENT_TOO_LARGE");
    if (stat.size !== item.bytes)
      throw new Error(`BASE_HASH_MISMATCH: ${item.path}`);
    let size = 0;
    while (size < item.bytes) {
      const read = await handle.read(
        target,
        offset + size,
        item.bytes - size,
        null,
      );
      if (read.bytesRead === 0) break;
      size += read.bytesRead;
    }
    if (size !== item.bytes) throw new Error("BROWSER_CONTENT_CHANGED");
    const extra = Buffer.allocUnsafe(1);
    const trailing = await handle.read(extra, 0, 1, null);
    if (trailing.bytesRead !== 0) throw new Error("BROWSER_CONTENT_CHANGED");
    const slice = target.subarray(offset, offset + item.bytes);
    if (digest(slice) !== item.sha256)
      throw new Error(`BASE_HASH_MISMATCH: ${item.path}`);
    return slice;
  } finally {
    await handle.close();
  }
}
const digest = (bytes: Uint8Array) =>
  createHash("sha256").update(bytes).digest("hex");

function skipWs(buf: Buffer, pos: number): number {
  while (pos < buf.length) {
    const b = buf[pos];
    if (b === 0x20 || b === 0x09 || b === 0x0a || b === 0x0d) pos += 1;
    else break;
  }
  return pos;
}

function skipJsonString(buf: Buffer, start: number): number {
  let pos = start + 1;
  while (pos < buf.length) {
    const quote = buf.indexOf(0x22, pos);
    if (quote === -1) throw new Error("BROWSER_CONTENT_IDENTITY_INVALID");
    let slashes = 0;
    for (let k = quote - 1; k >= start + 1 && buf[k] === 0x5c; k -= 1) {
      slashes += 1;
    }
    if ((slashes & 1) === 0) return quote + 1;
    pos = quote + 1;
  }
  throw new Error("BROWSER_CONTENT_IDENTITY_INVALID");
}

function skipJsonValue(buf: Buffer, start: number): number {
  let pos = skipWs(buf, start);
  const b = buf[pos];
  if (b === 0x22) return skipJsonString(buf, pos);
  if (b === 0x7b || b === 0x5b) {
    let depth = 1;
    pos += 1;
    while (pos < buf.length && depth > 0) {
      const byte = buf[pos];
      if (byte === 0x22) {
        pos = skipJsonString(buf, pos);
      } else if (byte === 0x7b || byte === 0x5b) {
        depth += 1;
        pos += 1;
      } else if (byte === 0x7d || byte === 0x5d) {
        depth -= 1;
        pos += 1;
      } else {
        pos += 1;
      }
    }
    if (depth !== 0) throw new Error("BROWSER_CONTENT_IDENTITY_INVALID");
    return pos;
  }
  while (pos < buf.length) {
    const byte = buf[pos];
    if (
      byte === 0x2c ||
      byte === 0x7d ||
      byte === 0x5d ||
      byte === 0x20 ||
      byte === 0x09 ||
      byte === 0x0a ||
      byte === 0x0d
    )
      break;
    pos += 1;
  }
  return pos;
}

/**
 * Extract only the top-level envelope and raw `"media"` slice from a SHA-256-verified
 * snapshot buffer without parsing tens of megabytes of card/script/set arrays.
 */
function extractVerifiedSnapshotHeader(buf: Buffer): {
  readonly schemaVersion: unknown;
  readonly compilerVersion: unknown;
  readonly manifest: unknown;
  readonly mediaSlice: Buffer;
} {
  let pos = skipWs(buf, 0);
  if (buf[pos] !== 0x7b) throw new Error("BROWSER_CONTENT_IDENTITY_INVALID");
  pos = skipWs(buf, pos + 1);
  let schemaVersion: unknown;
  let compilerVersion: unknown;
  let manifest: unknown;
  let mediaSlice: Buffer | null = null;
  while (pos < buf.length && buf[pos] !== 0x7d) {
    if (buf[pos] !== 0x22) throw new Error("BROWSER_CONTENT_IDENTITY_INVALID");
    const keyEnd = skipJsonString(buf, pos);
    const key = JSON.parse(buf.subarray(pos, keyEnd).toString("utf8"));
    pos = skipWs(buf, keyEnd);
    if (buf[pos] !== 0x3a) throw new Error("BROWSER_CONTENT_IDENTITY_INVALID");
    const valueStart = skipWs(buf, pos + 1);
    const valueEnd = skipJsonValue(buf, valueStart);
    if (key === "schemaVersion") {
      schemaVersion = JSON.parse(
        buf.subarray(valueStart, valueEnd).toString("utf8"),
      );
    } else if (key === "compilerVersion") {
      compilerVersion = JSON.parse(
        buf.subarray(valueStart, valueEnd).toString("utf8"),
      );
    } else if (key === "manifest") {
      manifest = JSON.parse(
        buf.subarray(valueStart, valueEnd).toString("utf8"),
      );
    } else if (key === "media") {
      mediaSlice = buf.subarray(valueStart, valueEnd);
    }
    pos = skipWs(buf, valueEnd);
    if (buf[pos] === 0x2c) {
      pos = skipWs(buf, pos + 1);
    } else if (buf[pos] !== 0x7d) {
      throw new Error("BROWSER_CONTENT_IDENTITY_INVALID");
    }
  }
  if (!mediaSlice) throw new Error("BROWSER_CONTENT_IDENTITY_INVALID");
  return { schemaVersion, compilerVersion, manifest, mediaSlice };
}

const CANONICAL_MANIFEST_NEEDLE = Buffer.from(',"manifest":{');
const CANONICAL_MEDIA_NEEDLE = Buffer.from(',"media":[');
const CANONICAL_SCHEMA_NEEDLE = Buffer.from(',"schemaVersion":1');
const CANONICAL_COMPILER_NEEDLE = Buffer.from(',"compilerVersion":1');

function extractCanonicalManifestAndMedia(buf: Buffer): {
  readonly manifest: Record<string, unknown>;
  readonly mediaStart: number;
  readonly mediaEnd: number;
} | null {
  if (
    buf.indexOf(CANONICAL_SCHEMA_NEEDLE) === -1 ||
    buf.indexOf(CANONICAL_COMPILER_NEEDLE) === -1
  )
    return null;
  const manifestPos = buf.indexOf(CANONICAL_MANIFEST_NEEDLE);
  if (manifestPos === -1) return null;
  const manifestStart = manifestPos + CANONICAL_MANIFEST_NEEDLE.length - 1;
  const manifestEnd = skipJsonValue(buf, manifestStart);
  let manifest: unknown;
  try {
    manifest = JSON.parse(
      buf.subarray(manifestStart, manifestEnd).toString("utf8"),
    );
  } catch {
    return null;
  }
  if (!record(manifest)) return null;
  const mediaPos = buf.indexOf(CANONICAL_MEDIA_NEEDLE, manifestEnd);
  if (mediaPos === -1) return null;
  const mediaStart = mediaPos + CANONICAL_MEDIA_NEEDLE.length - 1;
  return { manifest, mediaStart, mediaEnd: -1 };
}

function verifyPackEnvelopeFast(
  buf: Buffer,
  pack: CriticalRelease["packages"][number],
): { readonly mediaStart: number; readonly mediaEnd: number } {
  const canonical = extractCanonicalManifestAndMedia(buf);
  if (
    canonical &&
    canonical.manifest.packageId === pack.packageId &&
    canonical.manifest.version === pack.version
  ) {
    return {
      mediaStart: canonical.mediaStart,
      mediaEnd: canonical.mediaEnd,
    };
  }
  const header = extractVerifiedSnapshotHeader(buf);
  if (
    header.schemaVersion !== 1 ||
    header.compilerVersion !== 1 ||
    !record(header.manifest) ||
    header.manifest.packageId !== pack.packageId ||
    header.manifest.version !== pack.version
  )
    throw new Error("BROWSER_CONTENT_IDENTITY_INVALID");
  const mediaStart = header.mediaSlice.byteOffset - buf.byteOffset;
  return {
    mediaStart,
    mediaEnd: mediaStart + header.mediaSlice.byteLength,
  };
}

async function prepareFixture(projectRoot: string) {
  const folder = await realpath(
    path.join(projectRoot, "tauri/resources/readable-content"),
  );
  const pinned = await readFile(
    path.join(projectRoot, "assets/critical-release.json"),
  );
  const staged = await boundedFile(
    path.join(folder, "release.json"),
    1024 * 1024,
  );
  if (!pinned.equals(staged))
    throw new Error(
      "BROWSER_CONTENT_STAGE_MISMATCH: run npm run content:stage:native",
    );
  const manifest = release(JSON.parse(pinned.toString("utf8")));
  const packages = FIXED_PACKAGES.map((id) => {
    const pack = manifest.packages.find((pack) => pack.packageId === id);
    if (!pack) throw new Error(`BROWSER_CONTENT_PACKAGE_MISSING: ${id}`);
    return pack;
  });
  if (
    packages.reduce((total, pack) => total + pack.bytes, 0) >
    256 * 1024 * 1024
  )
    throw new Error("BROWSER_CONTENT_TOO_LARGE");
  async function verified(item: CriticalResource, maximum: number) {
    const resolved = await realpath(path.join(folder, item.path));
    if (!within(resolved, folder))
      throw new Error("BROWSER_CONTENT_PATH_REFUSED");
    const bytes = await boundedFile(resolved, maximum);
    if (bytes.length !== item.bytes || digest(bytes) !== item.sha256)
      throw new Error(`BASE_HASH_MISMATCH: ${item.path}`);
    return bytes;
  }
  const engineResource = manifest.engine.find(
    (item) => item.path === "duel-core/engine/ocgcore.sync.wasm",
  );
  const vendorResource = manifest.engine.find(
    (item) => item.path === "duel-core/engine/vendor-manifest.json",
  );
  if (!engineResource || !vendorResource)
    throw new Error("BROWSER_CONTENT_ENGINE_MISSING");
  const totalMetadataBytes =
    2 +
    Math.max(0, packages.length - 1) +
    packages.reduce((total, pack) => total + pack.bytes, 0);
  const metadata = Buffer.allocUnsafe(totalMetadataBytes);
  const packOffsets: number[] = [];
  let cursor = 0;
  metadata[cursor++] = 0x5b; // '['
  for (let i = 0; i < packages.length; i += 1) {
    if (i > 0) metadata[cursor++] = 0x2c; // ','
    packOffsets.push(cursor);
    cursor += packages[i]!.bytes;
  }
  metadata[cursor] = 0x5d; // ']'

  const [packSlices, packRoots, engine, vendor] = await Promise.all([
    Promise.all(
      packages.map(async (pack, i) => {
        const resolved = await realpath(path.join(folder, pack.path));
        if (!within(resolved, folder))
          throw new Error("BROWSER_CONTENT_PATH_REFUSED");
        return readVerifiedInto(
          resolved,
          pack,
          MAX_CRITICAL,
          metadata,
          packOffsets[i]!,
        );
      }),
    ),
    Promise.all(
      packages.map(async (pack) => {
        const root = await realpath(path.join(folder, pack.packageId));
        if (!within(root, folder))
          throw new Error("BROWSER_CONTENT_PATH_REFUSED");
        return root;
      }),
    ),
    verified(engineResource, 16 * 1024 * 1024),
    verified(vendorResource, 256 * 1024),
  ]);
  const pendingMedia: {
    packageId: string;
    root: string;
    packOffset: number;
    packLength: number;
    mediaStart: number;
    mediaEnd: number;
  }[] = [];
  for (let i = 0; i < packages.length; i += 1) {
    const pack = packages[i]!;
    const slice = packSlices[i]!;
    const mediaBounds = verifyPackEnvelopeFast(slice, pack);
    pendingMedia.push({
      packageId: pack.packageId,
      root: packRoots[i]!,
      packOffset: packOffsets[i]!,
      packLength: slice.length,
      mediaStart: mediaBounds.mediaStart,
      mediaEnd: mediaBounds.mediaEnd,
    });
  }
  const descriptor = parseContentDescriptor({
    sessionId: "fixture",
    generation: 1,
    packages,
    metadataBytes: metadata.length,
    metadataSha256: digest(metadata),
    engineBytes: engine.length,
    engineSha256: digest(engine),
    vendorManifest: vendor.toString("utf8"),
  });
  let mediaIndex: Map<string, { root: string; mapping: MediaMapping }> | null =
    null;
  let pendingRanges: typeof pendingMedia | null = pendingMedia;
  function getMedia(key: string) {
    if (!mediaIndex) {
      mediaIndex = new Map();
      for (const entry of pendingRanges ?? []) {
        const packSlice = metadata.subarray(
          entry.packOffset,
          entry.packOffset + entry.packLength,
        );
        const end =
          entry.mediaEnd >= 0
            ? entry.mediaEnd
            : skipJsonValue(packSlice, entry.mediaStart);
        const parsed = JSON.parse(
          packSlice.subarray(entry.mediaStart, end).toString("utf8"),
        );
        if (!Array.isArray(parsed))
          throw new Error("BROWSER_CONTENT_IDENTITY_INVALID");
        for (const item of parsed) {
          if (
            !record(item) ||
            typeof item.id !== "string" ||
            typeof item.path !== "string" ||
            typeof item.mime !== "string"
          )
            throw new Error("BROWSER_CONTENT_IDENTITY_INVALID");
          const token = Buffer.from(item.id).toString("hex");
          mediaIndex.set(`${entry.packageId}/${token}`, {
            root: entry.root,
            mapping: item as unknown as MediaMapping,
          });
        }
      }
      pendingRanges = null;
    }
    return mediaIndex.get(key);
  }
  return {
    descriptor: Buffer.from(JSON.stringify(descriptor)),
    metadata,
    engine,
    getMedia,
  };
}

/** Fixed development corpus only; never mounts a content directory or emits assets. */
export function browserGameContentPlugin(projectRoot: string): Plugin {
  return {
    name: "ascencio-browser-development-content",
    async configureServer(server) {
      if (server.config.mode !== "browser-dev") return;
      const fixture = await prepareFixture(projectRoot);
      const prefix = `${server.config.base}game-content/`;
      server.middlewares.use((request, response, next) => {
        const pathname = (request.url ?? "").split("?")[0] ?? "";
        if (!pathname.startsWith(prefix)) return next();
        if (request.method !== "GET" && request.method !== "HEAD") {
          response.statusCode = 405;
          response.setHeader("Allow", "GET, HEAD");
          response.end();
          return;
        }
        const suffix = pathname.slice(prefix.length);
        void (async () => {
          let bytes: Buffer;
          let mime = "application/json";
          if (suffix === "startup.json") bytes = fixture.descriptor;
          else if (suffix === "fixture/metadata.json") bytes = fixture.metadata;
          else if (suffix === "fixture/engine.wasm") {
            bytes = fixture.engine;
            mime = "application/wasm";
          } else if (suffix.startsWith("fixture/media/")) {
            const key = suffix.slice("fixture/media/".length);
            const item = fixture.getMedia(key);
            if (!item || !safePath(item.mapping.path)) {
              response.statusCode = 404;
              response.end();
              return;
            }
            const file = await realpath(
              path.join(item.root, item.mapping.path),
            );
            if (!within(file, item.root))
              throw new Error("BROWSER_CONTENT_PATH_REFUSED");
            bytes = await boundedFile(file, MAX_MEDIA);
            mime = item.mapping.mime;
          } else {
            response.statusCode = 404;
            response.end();
            return;
          }
          response.setHeader("Content-Type", mime);
          response.setHeader("Content-Length", bytes.length);
          response.setHeader("Cache-Control", "no-store");
          response.setHeader("X-Content-Type-Options", "nosniff");
          response.end(request.method === "HEAD" ? undefined : bytes);
        })().catch(() => {
          response.statusCode = 404;
          response.end();
        });
      });
    },
  };
}
