import { createHash } from "node:crypto";
import { readFile, realpath } from "node:fs/promises";
import path from "node:path";
import {
  isSafeManifestPath,
  parseRuntimeSnapshotManifest,
  type RuntimeSnapshotManifest,
} from "./runtime-manifest.ts";

export interface AssetManifest {
  readonly schemaVersion: number;
  readonly generatedAt: string;
  readonly sources: {
    readonly babelCdb: { readonly commit: string };
    readonly cardScripts: { readonly commit: string };
    readonly distribution: { readonly commit: string };
  };
  readonly files: readonly {
    readonly path: string;
    readonly bytes: number;
    readonly sha256: string;
  }[];
}

interface VendorManifest {
  readonly schemaVersion: number;
  readonly package: string;
  readonly version: string;
  readonly integrity: string;
  readonly embeddedCoreRevision: string;
  readonly coreVersion: readonly [number, number];
}

export async function buildRuntimeSnapshotManifest(
  assetRoot: string,
  vendorRoot: string,
  assetManifestPath: string = path.join(assetRoot, "manifest.json"),
): Promise<RuntimeSnapshotManifest> {
  const [assetBytes, vendorBytes] = await Promise.all([
    readFile(assetManifestPath),
    readFile(path.join(vendorRoot, "vendor-manifest.json")),
  ]);
  const assets = JSON.parse(assetBytes.toString("utf8")) as AssetManifest;
  const engine = JSON.parse(vendorBytes.toString("utf8")) as VendorManifest;
  if (assets.schemaVersion !== 1)
    throw new Error(`Unsupported asset schema: ${assets.schemaVersion}`);
  if (
    engine.schemaVersion !== 1 ||
    engine.package !== "ocgcore-wasm" ||
    engine.version !== "0.1.2"
  ) {
    throw new Error("Unsupported vendored engine manifest");
  }
  const assetManifestSha256 = sha256(assetBytes);
  const assetContentSha256 = runtimeAssetContentSha256(assets);
  const engineManifestSha256 = sha256(vendorBytes);
  const id = deriveRuntimeSnapshotId(assetContentSha256, engineManifestSha256);

  return parseRuntimeSnapshotManifest({
    schemaVersion: 1,
    generatedAt: assets.generatedAt,
    snapshotId: id,
    engine: {
      package: "ocgcore-wasm",
      version: "0.1.2",
      integrity: engine.integrity,
      coreVersion: engine.coreVersion,
      embeddedCoreRevision: engine.embeddedCoreRevision,
      manifestSha256: engineManifestSha256,
    },
    assets: {
      manifestSha256: assetManifestSha256,
      babelCdbRevision: assets.sources.babelCdb.commit,
      cardScriptsRevision: assets.sources.cardScripts.commit,
      distributionRevision: assets.sources.distribution.commit,
      files: assets.files,
    },
  });
}

export function runtimeAssetContentSha256(assets: AssetManifest): string {
  return sha256(
    JSON.stringify({
      schemaVersion: assets.schemaVersion,
      sources: assets.sources,
      files: assets.files,
    }),
  );
}

export function deriveRuntimeSnapshotId(
  assetContentSha256: string,
  engineManifestSha256: string,
): string {
  return sha256(
    JSON.stringify({
      schemaVersion: 1,
      assetContentSha256,
      engineManifestSha256,
    }),
  );
}

const VERIFY_CONCURRENCY = 16;

export async function verifyRuntimeSnapshotFiles(
  manifest: RuntimeSnapshotManifest,
  assetRoot: string,
  stringsRoot: string = path.join(assetRoot, "strings"),
): Promise<void> {
  const files = manifest.assets.files;
  if (files.length === 0) return;

  const entries = files.map((file) => {
    const isStrings = file.path.startsWith("strings/");
    const selectedRoot = isStrings ? stringsRoot : assetRoot;
    const selectedPath = isStrings
      ? file.path.slice("strings/".length)
      : file.path;
    return {
      file,
      selectedRoot,
      absolutePath: safeArtifactPath(selectedRoot, selectedPath),
    };
  });

  const canonicalRootPromises = new Map<string, Promise<string>>();
  const resolveCanonicalRoot = (root: string): Promise<string> => {
    let pending = canonicalRootPromises.get(root);
    if (pending === undefined) {
      pending = realpath(root);
      // Prevent unhandled rejection before per-file catch observes it.
      pending.catch(() => undefined);
      canonicalRootPromises.set(root, pending);
    }
    return pending;
  };

  const failures = new Array<string | null>(entries.length).fill(null);
  let nextIndex = 0;
  const workerCount = Math.min(VERIFY_CONCURRENCY, entries.length);
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (nextIndex < entries.length) {
        const index = nextIndex;
        nextIndex += 1;
        const { file, selectedRoot, absolutePath } = entries[index]!;
        try {
          const canonicalRoot = await resolveCanonicalRoot(selectedRoot);
          const canonicalPath = await realpath(absolutePath);
          const relative = path.relative(canonicalRoot, canonicalPath);
          if (
            relative === ".." ||
            relative.startsWith(`..${path.sep}`) ||
            path.isAbsolute(relative)
          )
            throw new Error(
              `Artifact path escapes snapshot root: ${file.path}`,
            );
          const bytes = await readFile(canonicalPath);
          if (bytes.byteLength !== file.bytes) {
            failures[index] =
              `${file.path}: expected ${file.bytes} bytes, found ${bytes.byteLength}`;
            continue;
          }
          const digest = sha256(bytes);
          if (digest !== file.sha256)
            failures[index] = `${file.path}: SHA-256 mismatch`;
        } catch (error) {
          failures[index] = `${file.path}: ${(error as Error).message}`;
        }
      }
    }),
  );

  const collected = failures.filter((entry): entry is string => entry !== null);
  if (collected.length > 0) {
    throw new Error(
      `Runtime snapshot validation failed:\n${collected.join("\n")}`,
    );
  }
}

export function safeArtifactPath(root: string, relativePath: string): string {
  if (relativePath.split(/[\\/]/).includes(".."))
    throw new Error(`Artifact path escapes snapshot root: ${relativePath}`);
  if (path.isAbsolute(relativePath) || !isSafeManifestPath(relativePath))
    throw new Error(`Artifact path must be safe and relative: ${relativePath}`);
  const resolvedRoot = path.resolve(root);
  const resolved = path.resolve(root, ...relativePath.split("/"));
  const relative = path.relative(resolvedRoot, resolved);
  if (relative.startsWith("..") || path.isAbsolute(relative)) {
    throw new Error(`Artifact path escapes snapshot root: ${relativePath}`);
  }
  return resolved;
}

function sha256(value: Uint8Array | string): string {
  return createHash("sha256").update(value).digest("hex");
}
