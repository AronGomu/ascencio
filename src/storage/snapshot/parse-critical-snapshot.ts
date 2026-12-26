import { parseCardDefinitions } from "../../cards/index.ts";
import { parseStoryDocument } from "../../story/ports/index.ts";
import type { CriticalSnapshot } from "../contracts/critical-snapshot.ts";
import type { PackageManifest } from "../contracts/package.ts";
import { parsePackageManifest } from "../schema/package-manifest.ts";
import { validateConfig } from "../schema/package-database.ts";

const scriptEncoder = new TextEncoder();

export const SNAPSHOT_KEYS = [
  "schemaVersion",
  "compilerVersion",
  "manifest",
  "config",
  "cards",
  "scripts",
  "sets",
  "decks",
  "opponents",
  "limits",
  "stories",
  "media",
] as const;

export const SNAPSHOT_ARRAY_CAPS = {
  cards: 50_000,
  scripts: 50_000,
  sets: 10_000,
  decks: 10_000,
  opponents: 10_000,
  limits: 50_000,
  stories: 10_000,
  media: 100_000,
} as const;

const MAX_SCRIPT_BYTES = 128 * 1024 * 1024;

export class SnapshotFailure extends Error {
  readonly code: string;
  readonly pointer: string;
  readonly received: unknown;
  constructor(code: string, pointer: string, received?: unknown) {
    super(`${code}: ${pointer}`);
    this.code = code;
    this.pointer = pointer;
    this.received = received;
  }
}
function requireValue(
  condition: unknown,
  pointer: string,
  code = "SNAPSHOT_SCHEMA",
): asserts condition {
  if (!condition) throw new SnapshotFailure(code, pointer);
}
function record(
  value: unknown,
  keys: readonly string[],
  pointer: string,
): Record<string, unknown> {
  requireValue(
    value !== null && typeof value === "object" && !Array.isArray(value),
    pointer,
  );
  const r = value as Record<string, unknown>;
  requireValue(
    Object.keys(r).length === keys.length &&
      keys.every((key) => Object.hasOwn(r, key)),
    pointer,
  );
  return r;
}
function text(value: unknown): value is string {
  return typeof value === "string" && value.length <= 1_048_576;
}
function id(value: unknown): value is string {
  return text(value) && value.length > 0 && value.length <= 256;
}
function positive(value: unknown): boolean {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}
function rows(
  value: unknown,
  pointer: string,
  key: string,
  cap = 50_000,
): Record<string, unknown>[] {
  requireValue(
    Array.isArray(value) && value.length <= cap,
    pointer,
    "SNAPSHOT_SIZE",
  );
  const ids = new Set<unknown>();
  return value.map((row, index) => {
    requireValue(
      row !== null && typeof row === "object" && !Array.isArray(row),
      `${pointer}/${index}`,
    );
    const r = row as Record<string, unknown>;
    requireValue(
      !ids.has(r[key]),
      `${pointer}/${index}/${key}`,
      "ENTITY_DUPLICATE",
    );
    ids.add(r[key]);
    return r;
  });
}

export function validateSnapshotConfig(
  manifest: PackageManifest,
  config: unknown,
): void {
  const configForValidation =
    config &&
    typeof config === "object" &&
    !Array.isArray(config) &&
    "mapAssetPath" in config
      ? { ...config, mapAssetPath: null }
      : config;
  requireValue(validateConfig(manifest, configForValidation), "/config");
  if (config && typeof config === "object" && "mapAssetPath" in config)
    requireValue(
      (config as { mapAssetPath: unknown }).mapAssetPath === null ||
        (text((config as { mapAssetPath: unknown }).mapAssetPath) &&
          (config as { mapAssetPath: string }).mapAssetPath.length <= 1024),
      "/config/mapAssetPath",
    );
}

export function validateSnapshotCard(
  card: unknown,
  index: number,
  cardCodes?: Set<number>,
): number {
  const p = `/cards/${index}`;
  const c = record(card, ["definition", "texts"], p);
  const d = record(
    c.definition,
    [
      "code",
      "alias",
      "setcodes",
      "type",
      "level",
      "attribute",
      "race",
      "attack",
      "defense",
      "lscale",
      "rscale",
      "linkMarker",
      "scope",
    ],
    `${p}/definition`,
  );
  if (cardCodes) {
    requireValue(
      !cardCodes.has(d.code as number),
      `${p}/definition/code`,
      "ENTITY_DUPLICATE",
    );
    cardCodes.add(d.code as number);
  }
  const texts = rows(c.texts, `${p}/texts`, "locale", 64);
  requireValue(texts.length > 0, `${p}/texts`);
  for (const [j, input] of texts.entries()) {
    const t = record(
      input,
      ["locale", "name", "description", "strings"],
      `${p}/texts/${j}`,
    );
    requireValue(
      id(t.locale) &&
        text(t.name) &&
        text(t.description) &&
        Array.isArray(t.strings) &&
        t.strings.length <= 256 &&
        t.strings.every(text),
      `${p}/texts/${j}`,
    );
    try {
      parseCardDefinitions([
        {
          ...d,
          ...t,
          images: {
            full: { code: d.code, variant: "full" },
            cropped: { code: d.code, variant: "cropped" },
          },
        },
      ]);
    } catch {
      throw new SnapshotFailure("CARD_SCHEMA", `${p}/definition`);
    }
  }
  return d.code as number;
}

export function validateSnapshotScript(input: unknown, index: number): string {
  const s = record(input, ["name", "source"], `/scripts/${index}`);
  requireValue(
    id(s.name) && /^[A-Za-z0-9_-]+\.lua$/.test(s.name) && text(s.source),
    `/scripts/${index}`,
  );
  return s.source;
}

export function validateSnapshotScriptBytes(
  scripts: readonly { readonly source: string }[],
): void {
  // Each UTF-16 code unit encodes to at most 3 UTF-8 bytes; skip TextEncoder when bounded.
  let maxPossibleBytes = 0;
  for (let i = 0; i < scripts.length; i += 1) {
    maxPossibleBytes += scripts[i]!.source.length * 3;
  }
  if (maxPossibleBytes <= MAX_SCRIPT_BYTES) return;
  let scriptBytes = 0;
  for (let i = 0; i < scripts.length; i += 1) {
    scriptBytes += scriptEncoder.encode(scripts[i]!.source).length;
    if (scriptBytes > MAX_SCRIPT_BYTES)
      throw new SnapshotFailure("SNAPSHOT_SIZE", "/scripts");
  }
}

export function validateSnapshotSet(input: unknown, index: number): void {
  const p = `/sets/${index}`;
  const s = record(
    input,
    ["id", "name", "releaseYear", "imageAssetPath", "cards"],
    p,
  );
  requireValue(
    id(s.id) &&
      text(s.name) &&
      (s.releaseYear === null ||
        (positive(s.releaseYear) && Number(s.releaseYear) <= 9999)) &&
      (s.imageAssetPath === null ||
        (text(s.imageAssetPath) && s.imageAssetPath.length <= 1024)),
    p,
  );
  requireValue(
    Array.isArray(s.cards) && s.cards.length <= 50_000,
    `${p}/cards`,
  );
  const printings = new Set<string>();
  for (const [j, inputCard] of s.cards.entries()) {
    const c = record(
      inputCard,
      [
        "code",
        "name",
        "rarity",
        "printingCode",
        "sourceRarity",
        "sourceRarityCode",
      ],
      `${p}/cards/${j}`,
    );
    requireValue(
      positive(c.code) &&
        [
          c.name,
          c.rarity,
          c.printingCode,
          c.sourceRarity,
          c.sourceRarityCode,
        ].every(text),
      `${p}/cards/${j}`,
    );
    const identity = JSON.stringify([
      c.code,
      c.printingCode,
      c.sourceRarity,
      c.sourceRarityCode,
    ]);
    requireValue(
      !printings.has(identity),
      `${p}/cards/${j}`,
      "ENTITY_DUPLICATE",
    );
    printings.add(identity);
  }
}

export function validateSnapshotDeck(input: unknown, index: number): void {
  const d = record(
    input,
    [
      "id",
      "name",
      "main",
      "extra",
      "side",
      ...(input && typeof input === "object" && "requiredAi" in input
        ? ["requiredAi"]
        : []),
    ],
    `/decks/${index}`,
  );
  requireValue(id(d.id) && text(d.name), `/decks/${index}`);
  if (d.requiredAi !== undefined) {
    const ai = record(
      d.requiredAi,
      ["runtime", "packageId", "policy"],
      `/decks/${index}/requiredAi`,
    );
    requireValue(
      ["typescript", "wasm", "native"].includes(String(ai.runtime)) &&
        typeof ai.packageId === "string" &&
        /^[a-z0-9][a-z0-9._-]{0,79}$/.test(ai.packageId) &&
        (ai.runtime !== "typescript" || ai.packageId === "builtin") &&
        ["basic", "generalist", "random"].includes(String(ai.policy)),
      `/decks/${index}/requiredAi`,
    );
  }
  for (const zone of ["main", "extra", "side"])
    requireValue(
      Array.isArray(d[zone]) &&
        (d[zone] as unknown[]).length <= 1000 &&
        (d[zone] as unknown[]).every(positive),
      `/decks/${index}/${zone}`,
    );
}

export function validateSnapshotOpponent(
  input: unknown,
  index: number,
  deckIds: { has(value: string): boolean },
): void {
  const o = record(
    input,
    ["id", "name", "line", "deckId", "policyId"],
    `/opponents/${index}`,
  );
  requireValue(
    id(o.id) && text(o.name) && text(o.line) && o.policyId === "basic",
    `/opponents/${index}`,
  );
  requireValue(
    typeof o.deckId === "string" && deckIds.has(o.deckId),
    `/opponents/${index}/deckId`,
    "REFERENCE_MISSING",
  );
}

export function validateSnapshotLimit(row: unknown, index: number): unknown {
  requireValue(
    Array.isArray(row) &&
      row.length === 2 &&
      positive(row[0]) &&
      [0, 1, 2].includes(row[1]),
    `/limits/${index}`,
  );
  return row[0];
}

export function validateSnapshotStory(story: unknown, index: number): void {
  try {
    parseStoryDocument(story);
  } catch (error) {
    const pointer =
      error &&
      typeof error === "object" &&
      "pointer" in error &&
      typeof error.pointer === "string"
        ? error.pointer
        : "";
    throw new SnapshotFailure("STORY_SCHEMA", `/stories/${index}${pointer}`);
  }
}

export function validateSnapshotMedia(input: unknown, index: number): void {
  const m = record(input, ["id", "path", "mime"], `/media/${index}`);
  requireValue(
    id(m.id) || (text(m.id) && m.id.length <= 1024),
    `/media/${index}/id`,
  );
  requireValue(
    text(m.path) && m.path.length <= 1024,
    `/media/${index}/path`,
    "MEDIA_PATH",
  );
  requireValue(id(m.mime), `/media/${index}/mime`);
}

function parseEnvelope(value: unknown): {
  readonly record: Record<string, unknown>;
  readonly manifest: PackageManifest;
} {
  const r = record(value, SNAPSHOT_KEYS, "");
  requireValue(
    r.schemaVersion === 1 && r.compilerVersion === 1,
    "",
    "SNAPSHOT_SCHEMA",
  );
  const manifest = parsePackageManifest(r.manifest);
  requireValue(manifest.kind === "ok", "/manifest");
  validateSnapshotConfig(manifest.value, r.config);
  return { record: r, manifest: manifest.value };
}

/**
 * Authenticated base-snapshot fast-path (ADR-104): verifies envelope, schema/compiler
 * versions, package manifest, package config, and collection bounds after SHA-256
 * digest verification without repeating per-entity authoring validation.
 */
export function parseVerifiedCriticalSnapshot(
  value: unknown,
): CriticalSnapshot {
  const { record: r } = parseEnvelope(value);
  for (const [key, cap] of Object.entries(SNAPSHOT_ARRAY_CAPS)) {
    const field = r[key];
    requireValue(Array.isArray(field), `/${key}`, "SNAPSHOT_SCHEMA");
    requireValue(field.length <= cap, `/${key}`, "SNAPSHOT_SIZE");
  }
  return value as CriticalSnapshot;
}

/** Authoring validation. Authenticated native base loads only need the envelope/bounds. */
export function parseCriticalSnapshot(value: unknown): CriticalSnapshot {
  const { record: r } = parseEnvelope(value);
  requireValue(
    Array.isArray(r.cards) && r.cards.length <= SNAPSHOT_ARRAY_CAPS.cards,
    "/cards",
    "SNAPSHOT_SIZE",
  );
  const cardCodes = new Set<number>();
  for (const [index, card] of r.cards.entries()) {
    validateSnapshotCard(card, index, cardCodes);
  }
  const scriptRows = rows(
    r.scripts,
    "/scripts",
    "name",
    SNAPSHOT_ARRAY_CAPS.scripts,
  );
  let scriptBytes = 0;
  for (const [i, input] of scriptRows.entries()) {
    const source = validateSnapshotScript(input, i);
    scriptBytes += scriptEncoder.encode(source).length;
  }
  requireValue(scriptBytes <= MAX_SCRIPT_BYTES, "/scripts", "SNAPSHOT_SIZE");
  for (const [i, input] of rows(
    r.sets,
    "/sets",
    "id",
    SNAPSHOT_ARRAY_CAPS.sets,
  ).entries()) {
    validateSnapshotSet(input, i);
  }
  const decks = rows(r.decks, "/decks", "id", SNAPSHOT_ARRAY_CAPS.decks);
  const deckIds = new Set<string>();
  for (const [i, input] of decks.entries()) {
    validateSnapshotDeck(input, i);
    deckIds.add(input.id as string);
  }
  for (const [i, input] of rows(
    r.opponents,
    "/opponents",
    "id",
    SNAPSHOT_ARRAY_CAPS.opponents,
  ).entries()) {
    validateSnapshotOpponent(input, i, deckIds);
  }
  requireValue(
    Array.isArray(r.limits) && r.limits.length <= SNAPSHOT_ARRAY_CAPS.limits,
    "/limits",
  );
  const limits = new Set<unknown>();
  for (const [i, row] of r.limits.entries()) {
    const code = validateSnapshotLimit(row, i);
    requireValue(!limits.has(code), `/limits/${i}`, "ENTITY_DUPLICATE");
    limits.add(code);
  }
  for (const [i, story] of rows(
    r.stories,
    "/stories",
    "contentId",
    SNAPSHOT_ARRAY_CAPS.stories,
  ).entries()) {
    validateSnapshotStory(story, i);
  }
  for (const [i, input] of rows(
    r.media,
    "/media",
    "id",
    SNAPSHOT_ARRAY_CAPS.media,
  ).entries()) {
    validateSnapshotMedia(input, i);
  }
  return value as CriticalSnapshot;
}
