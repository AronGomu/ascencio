import { sha256 } from "@noble/hashes/sha2.js";
import {
  readableCard,
  ReadableCardFailure,
} from "../snapshot/readable-card.ts";
import {
  fieldsOverlap,
  OverrideFieldsFailure,
  replaceOverrideFields,
  writtenFields,
} from "./override-fields.ts";
import { bytesToHex } from "@noble/hashes/utils.js";
import type { CriticalSnapshot } from "../contracts/critical-snapshot.ts";
import type {
  StartupDiagnostic,
  DiagnosticLocation,
} from "../contracts/startup-diagnostic.ts";
import {
  SNAPSHOT_ARRAY_CAPS,
  SnapshotFailure,
  validateSnapshotCard,
  validateSnapshotConfig,
  validateSnapshotDeck,
  validateSnapshotLimit,
  validateSnapshotMedia,
  validateSnapshotOpponent,
  validateSnapshotScript,
  validateSnapshotScriptBytes,
  validateSnapshotSet,
  validateSnapshotStory,
} from "../snapshot/parse-critical-snapshot.ts";
import { validAssetPath } from "../schema/package-database.ts";
import { validModId } from "./mod-preferences.ts";
import type {
  ContentComposition,
  LoadedMod,
  ModManifest,
} from "./mod-contracts.ts";

type ListKind =
  | "cards"
  | "scripts"
  | "sets"
  | "decks"
  | "opponents"
  | "limits"
  | "stories"
  | "media";

export class ModCompositionFailure extends Error {
  readonly diagnostics: readonly StartupDiagnostic[];
  constructor(diagnostics: readonly StartupDiagnostic[]) {
    super("MOD_COMPOSITION_FAILED");
    this.diagnostics = diagnostics;
  }
}
const encoder = new TextEncoder();
function hash(value: string): string {
  return bytesToHex(sha256(encoder.encode(value)));
}
function source(mod: string, file: string, pointer = ""): DiagnosticLocation {
  return { modId: mod, file, pointer };
}
function diagnostic(
  code: string,
  message: string,
  location: DiagnosticLocation,
  related?: DiagnosticLocation,
): StartupDiagnostic {
  return {
    code,
    severity: "error",
    phase: "mod-composition",
    message,
    source: location,
    notes: related ? [{ message: "Previous writer", source: related }] : [],
    causes: [],
    remediation:
      "Correct this enabled mod, its references or dependency/conflict declarations, then retry startup.",
  };
}
function fail(
  code: string,
  message: string,
  location: DiagnosticLocation,
  related?: DiagnosticLocation,
): never {
  throw new ModCompositionFailure([
    diagnostic(code, message, location, related),
  ]);
}
function exact(
  value: unknown,
  keys: readonly string[],
): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const obj = value as Record<string, unknown>;
  let count = 0;
  for (const key in obj) {
    if (Object.hasOwn(obj, key)) count += 1;
  }
  if (count !== keys.length) return false;
  for (let i = 0; i < keys.length; i += 1) {
    if (!Object.hasOwn(obj, keys[i]!)) return false;
  }
  return true;
}
function version(value: unknown): value is string {
  return (
    typeof value === "string" &&
    /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/.test(value)
  );
}
function entityIdentity(kind: ListKind, row: unknown): string {
  if (kind === "limits") return String((row as readonly unknown[])[0]);
  const r = row as Record<string, unknown>;
  if (kind === "cards") return String((r.definition as { code: number }).code);
  if (kind === "scripts") return String(r.name);
  if (kind === "stories") return String(r.contentId);
  return String(r.id);
}
function sortedIndices(indices: ReadonlySet<number>): number[] {
  return [...indices].sort((a, b) => a - b);
}

export function validateModManifest(
  value: unknown,
  expectedId?: string,
): ModManifest {
  const location = source(expectedId ?? "unknown", "mod.json");
  if (
    !exact(value, [
      "schemaVersion",
      "id",
      "version",
      "contentApi",
      "base",
      "dependencies",
      "entities",
      "media",
    ]) ||
    value.schemaVersion !== 1 ||
    value.contentApi !== 1 ||
    !validModId(value.id) ||
    (expectedId !== undefined && value.id !== expectedId) ||
    !version(value.version)
  )
    fail(
      "MOD_MANIFEST_SCHEMA",
      "Expected a versioned content API 1 mod manifest",
      location,
    );
  for (const key of ["base", "dependencies", "entities", "media"] as const)
    if (
      !Array.isArray(value[key]) ||
      value[key].length > (key === "entities" || key === "media" ? 10_000 : 64)
    )
      fail("MOD_SIZE", `Too many ${key}`, { ...location, pointer: `/${key}` });
  const m = value as unknown as ModManifest;
  const dependencyIds = new Set<string>();
  for (const [i, dependency] of m.dependencies.entries()) {
    if (
      !exact(dependency, ["id", "version"]) ||
      !validModId(dependency.id) ||
      !version(dependency.version) ||
      dependency.id === m.id ||
      dependencyIds.has(dependency.id)
    )
      fail("MOD_DEPENDENCY_INVALID", "Expected unique versioned dependencies", {
        ...location,
        pointer: `/dependencies/${i}`,
      });
    dependencyIds.add(dependency.id);
  }
  for (const [i, base] of m.base.entries())
    if (
      !exact(base, ["packageId", "version"]) ||
      typeof base.packageId !== "string" ||
      !version(base.version)
    )
      fail("MOD_BASE_INVALID", "Expected a package and exact base version", {
        ...location,
        pointer: `/base/${i}`,
      });
  const paths = new Set<string>();
  for (const [i, entity] of m.entities.entries()) {
    if (
      !exact(entity, [
        "kind",
        "packageId",
        "operation",
        "id",
        "path",
        "resolves",
      ]) ||
      ![
        "cards",
        "scripts",
        "sets",
        "decks",
        "opponents",
        "limits",
        "stories",
        "config",
      ].includes(entity.kind) ||
      typeof entity.packageId !== "string" ||
      !["add", "override"].includes(entity.operation) ||
      typeof entity.id !== "string" ||
      entity.id.length < 1 ||
      entity.id.length > 256 ||
      !validAssetPath(entity.path) ||
      entity.path.split("/").length > 8 ||
      !Array.isArray(entity.resolves) ||
      !entity.resolves.every(validModId) ||
      new Set(entity.resolves).size !== entity.resolves.length ||
      paths.has(entity.path)
    )
      fail(
        "MOD_ENTITY_SCHEMA",
        "Expected a unique scoped entity file and explicit operation",
        { ...location, pointer: `/entities/${i}` },
      );
    paths.add(entity.path);
  }
  for (const [i, mapping] of m.media.entries())
    if (
      !exact(mapping, [
        "packageId",
        "id",
        "path",
        "mime",
        "operation",
        "resolves",
      ]) ||
      typeof mapping.packageId !== "string" ||
      typeof mapping.id !== "string" ||
      typeof mapping.path !== "string" ||
      typeof mapping.mime !== "string" ||
      mapping.id.length > 1024 ||
      mapping.path.length > 1024 ||
      mapping.mime.length > 256 ||
      !["add", "override"].includes(mapping.operation) ||
      !Array.isArray(mapping.resolves) ||
      !mapping.resolves.every(validModId)
    )
      fail(
        "MOD_MEDIA_SCHEMA",
        "Expected a logical media mapping and explicit operation",
        { ...location, pointer: `/media/${i}` },
      );
  return m;
}

/** Stable high-range codes; collisions fail rather than depend on discovery order. */
export function modEngineCode(qualifiedId: string): number {
  return (
    0x4000_0000 +
    (Number.parseInt(hash(qualifiedId).slice(0, 8), 16) & 0x3fff_ffff)
  );
}

export function composeMods(
  base: readonly CriticalSnapshot[],
  input: readonly LoadedMod[],
  baseIdentities: readonly string[],
) {
  const mods = new Map<string, LoadedMod>();
  for (const entry of input) {
    const manifest = validateModManifest(entry.manifest, entry.manifest.id);
    if (!/^[a-f0-9]{64}$/.test(entry.sha256) || mods.has(manifest.id))
      fail(
        "MOD_DUPLICATE",
        "Duplicate mod identity or invalid content receipt",
        source(manifest.id, "mod.json"),
      );
    mods.set(manifest.id, entry);
  }
  const ordered: LoadedMod[] = [],
    active = new Set<string>(),
    done = new Set<string>();
  function visit(mod: LoadedMod) {
    const m = mod.manifest;
    if (done.has(m.id)) return;
    if (active.has(m.id))
      fail(
        "MOD_DEPENDENCY_CYCLE",
        "Mod dependency cycle",
        source(m.id, "mod.json", "/dependencies"),
      );
    active.add(m.id);
    for (const d of [...m.dependencies].sort((a, b) =>
      a.id.localeCompare(b.id),
    )) {
      const parent = mods.get(d.id);
      if (!parent || parent.manifest.version !== d.version)
        fail(
          "MOD_DEPENDENCY_MISSING",
          `Enable ${d.id} version ${d.version}`,
          source(m.id, "mod.json", "/dependencies"),
        );
      visit(parent);
    }
    for (const required of m.base)
      if (
        !base.some(
          (p) =>
            p.manifest.packageId === required.packageId &&
            p.manifest.version === required.version,
        )
      )
        fail(
          "MOD_BASE_INCOMPATIBLE",
          `Requires ${required.packageId} ${required.version}`,
          source(m.id, "mod.json", "/base"),
        );
    active.delete(m.id);
    done.add(m.id);
    ordered.push(mod);
  }
  for (const mod of [...mods.values()].sort((a, b) =>
    a.manifest.id.localeCompare(b.manifest.id),
  ))
    visit(mod);
  const packs: CriticalSnapshot[] = [...base];
  const packIndexById = new Map<string, number>();
  for (let i = 0; i < packs.length; i += 1) {
    packIndexById.set(packs[i]!.manifest.packageId, i);
  }
  const clonedPacks = new Set<number>();
  const clonedLists = new Map<number, Set<ListKind>>();
  const entityIndexes = new Map<
    number,
    Partial<Record<ListKind, Map<string, number>>>
  >();
  const dirtyConfig = new Set<number>();
  const dirtyIndices = new Map<
    number,
    Partial<Record<ListKind, Set<number>>>
  >();

  function ensureMutablePack(packIndex: number): Record<string, unknown> {
    if (!clonedPacks.has(packIndex)) {
      packs[packIndex] = { ...packs[packIndex]! };
      clonedPacks.add(packIndex);
    }
    return packs[packIndex] as unknown as Record<string, unknown>;
  }

  function ensureMutableList(packIndex: number, kind: ListKind): unknown[] {
    const mutablePack = ensureMutablePack(packIndex);
    let cloned = clonedLists.get(packIndex);
    if (!cloned) {
      cloned = new Set<ListKind>();
      clonedLists.set(packIndex, cloned);
    }
    if (!cloned.has(kind)) {
      mutablePack[kind] = (mutablePack[kind] as readonly unknown[]).slice();
      cloned.add(kind);
    }
    return mutablePack[kind] as unknown[];
  }

  function getEntityIndex(
    packIndex: number,
    kind: ListKind,
  ): Map<string, number> {
    let byKind = entityIndexes.get(packIndex);
    if (!byKind) {
      byKind = {};
      entityIndexes.set(packIndex, byKind);
    }
    let map = byKind[kind];
    if (!map) {
      const list = packs[packIndex]![kind] as readonly unknown[];
      map = new Map<string, number>();
      for (let i = 0; i < list.length; i += 1) {
        map.set(entityIdentity(kind, list[i]), i);
      }
      byKind[kind] = map;
    }
    return map;
  }

  function markDirty(packIndex: number, kind: ListKind, idx: number): void {
    let byKind = dirtyIndices.get(packIndex);
    if (!byKind) {
      byKind = {};
      dirtyIndices.set(packIndex, byKind);
    }
    let set = byKind[kind];
    if (!set) {
      set = new Set<number>();
      byKind[kind] = set;
    }
    set.add(idx);
  }

  const codes = new Set<number>();
  for (let i = 0; i < base.length; i += 1) {
    const cards = base[i]!.cards;
    for (let j = 0; j < cards.length; j += 1) {
      codes.add(cards[j]!.definition.code);
    }
  }
  const allocated = new Map<string, number>();
  for (const mod of ordered)
    for (const e of mod.manifest.entities) {
      if (e.kind !== "cards" || e.operation !== "add") continue;
      if (!e.id.startsWith(`${mod.manifest.id}:`))
        fail(
          "MOD_ID_NAMESPACE",
          "Added card IDs must start with the mod ID",
          source(mod.manifest.id, e.path, "/id"),
        );
      const code = modEngineCode(e.id);
      if (codes.has(code) || allocated.has(e.id))
        fail(
          "MOD_CODE_COLLISION",
          `Engine code collision for ${e.id}`,
          source(mod.manifest.id, e.path),
        );
      codes.add(code);
      allocated.set(e.id, code);
    }
  const writers = new Map<
    string,
    { mod: string; location: DiagnosticLocation }
  >();
  const fieldWriters = new Map<
    string,
    Map<string, { mod: string; location: DiagnosticLocation }>
  >();
  const mediaOwners = new Map<
    string,
    { modId: string; packageId: string; id: string }
  >();
  const ancestorMap = new Map<string, Set<string>>();
  for (const mod of ordered) {
    const set = new Set<string>();
    for (const d of mod.manifest.dependencies) {
      set.add(d.id);
      const parentAncestors = ancestorMap.get(d.id);
      if (parentAncestors) {
        for (const grand of parentAncestors) set.add(grand);
      }
    }
    ancestorMap.set(mod.manifest.id, set);
  }
  function ancestors(id: string, target: string): boolean {
    return ancestorMap.get(id)?.has(target) ?? false;
  }
  function numberRef(value: unknown, location: DiagnosticLocation): number {
    if (typeof value === "number") return value;
    if (typeof value === "string" && allocated.has(value))
      return allocated.get(value)!;
    if (
      typeof value === "string" &&
      /^[1-9][0-9]*$/.test(value) &&
      codes.has(Number(value))
    )
      return Number(value);
    if (
      typeof value === "string" &&
      /^official:[1-9][0-9]*$/.test(value) &&
      codes.has(Number(value.slice(9)))
    )
      return Number(value.slice(9));
    fail("MOD_REFERENCE_MISSING", `Unknown card ${String(value)}`, location);
  }
  for (const mod of ordered) {
    const m = mod.manifest,
      files = new Map(mod.files.map((f) => [f.path, f.value]));
    if (files.size !== mod.files.length || files.size !== m.entities.length)
      fail(
        "MOD_SOURCE_SET",
        "Entity files differ from the manifest",
        source(m.id, "mod.json"),
      );
    const pinnedBaseIds = new Set(m.base.map((pin) => pin.packageId));
    for (const e of m.entities) {
      const location = source(m.id, e.path);
      const packIndex = packIndexById.get(e.packageId);
      if (packIndex === undefined)
        fail("MOD_TARGET_MISSING", `Missing package ${e.packageId}`, location);
      const pack = packs[packIndex]!;
      if (
        (e.kind === "cards" || e.kind === "scripts" || e.kind === "sets") &&
        pack.manifest.packageType !== "card-library"
      )
        fail(
          "MOD_ENTITY_PACKAGE",
          `${e.kind} must target a card-library module`,
          location,
        );
      if (!pinnedBaseIds.has(e.packageId))
        fail(
          "MOD_BASE_UNDECLARED",
          `Declare the exact base version for ${e.packageId}`,
          source(m.id, "mod.json", "/base"),
        );
      if (e.packageId === "duel-core")
        fail(
          "MOD_ENGINE_OVERRIDE_REFUSED",
          "Frozen engine resources/config cannot be overridden",
          location,
        );
      let value = structuredClone(files.get(e.path));
      if (value === undefined)
        fail("MOD_SOURCE_MISSING", "Declared entity file missing", location);
      let target = e.id;
      if (
        e.kind === "cards" &&
        value &&
        typeof value === "object" &&
        "engine" in value
      ) {
        try {
          value = readableCard(value);
        } catch (error) {
          fail("MOD_CARD_SCHEMA", "Invalid readable card fields", {
            ...location,
            pointer: error instanceof ReadableCardFailure ? error.pointer : "",
          });
        }
      }
      let patchFields: unknown;
      if (e.operation === "override" && exact(value, ["fields"])) {
        patchFields = value.fields;
        let original: unknown;
        if (e.kind === "config") {
          original = pack.config;
        } else {
          const lookupKey =
            e.kind === "cards"
              ? String(
                  allocated.get(e.id) ?? Number(e.id.replace(/^official:/, "")),
                )
              : e.kind === "scripts"
                ? e.id.startsWith("card:")
                  ? `c${numberRef(e.id.slice(5), location)}.lua`
                  : e.id
                : e.kind === "limits"
                  ? String(numberRef(e.id, location))
                  : e.id;
          const idx = getEntityIndex(packIndex, e.kind).get(lookupKey);
          original =
            idx !== undefined
              ? (pack[e.kind] as readonly unknown[])[idx]
              : undefined;
        }
        if (!original)
          fail(
            "MOD_TARGET_MISSING",
            `Missing override target ${e.id}`,
            location,
          );
        try {
          value = replaceOverrideFields(original, patchFields);
          if (e.kind === "cards") value = { id: e.id, ...(value as object) };
        } catch (error) {
          fail(
            "MOD_OVERRIDE_FIELD",
            "Override fields must be declared by the target schema and preserve identity",
            {
              ...location,
              pointer:
                error instanceof OverrideFieldsFailure
                  ? `/fields${error.pointer}`
                  : "/fields",
            },
          );
        }
      }
      if (e.kind === "cards") {
        if (
          !exact(value, ["id", "definition", "texts"]) ||
          value.id !== e.id ||
          !value.definition ||
          typeof value.definition !== "object"
        )
          fail(
            "MOD_CARD_SCHEMA",
            "Expected id, engine definition and localized texts",
            location,
          );
        const rawDefinition = value.definition as Record<string, unknown>;
        const code =
          e.operation === "add"
            ? allocated.get(e.id)!
            : (allocated.get(e.id) ?? Number(e.id.replace(/^official:/, "")));
        if (
          e.operation === "add" &&
          rawDefinition.code !== 0 &&
          rawDefinition.code !== code
        )
          fail(
            "MOD_CODE_EXPLICIT",
            `Use code 0 or deterministic code ${code}`,
            { ...location, pointer: "/definition/code" },
          );
        if (e.operation === "override" && rawDefinition.code !== code)
          fail(
            "MOD_IDENTITY_CHANGED",
            "An override must preserve the official engine code",
            { ...location, pointer: "/definition/code" },
          );
        const definition =
          rawDefinition.code === code
            ? rawDefinition
            : { ...rawDefinition, code };
        target = String(code);
        value = { definition, texts: value.texts };
      } else if (e.kind === "scripts") {
        if (typeof value !== "string")
          fail("MOD_SCRIPT_SCHEMA", "Expected Lua source bytes", location);
        target = e.id.startsWith("card:")
          ? `c${numberRef(e.id.slice(5), location)}.lua`
          : e.id;
        value = { name: target, source: value };
      } else if (e.kind === "decks") {
        if (!value || typeof value !== "object" || Array.isArray(value))
          fail("MOD_DECK_SCHEMA", "Expected deck fields", location);
        const deck = value as Record<string, unknown>;
        for (const zone of ["main", "extra", "side"]) {
          if (!Array.isArray(deck[zone]))
            fail("MOD_DECK_SCHEMA", "Expected card references", {
              ...location,
              pointer: `/${zone}`,
            });
          deck[zone] = (deck[zone] as unknown[]).map((v) =>
            numberRef(v, location),
          );
        }
      }
      if (
        e.kind === "sets" &&
        value &&
        typeof value === "object" &&
        !Array.isArray(value)
      ) {
        const set = value as Record<string, unknown>;
        if (!Array.isArray(set.cards))
          fail("MOD_SET_SCHEMA", "Expected card printings", {
            ...location,
            pointer: "/cards",
          });
        set.cards = set.cards.map((card, index) => {
          if (!card || typeof card !== "object" || Array.isArray(card))
            fail("MOD_SET_SCHEMA", "Expected printing fields", {
              ...location,
              pointer: `/cards/${index}`,
            });
          return {
            ...card,
            code: numberRef((card as Record<string, unknown>).code, {
              ...location,
              pointer: `/cards/${index}/code`,
            }),
          };
        });
      }
      if (e.kind === "limits") {
        target = String(numberRef(e.id, location));
        if (!Array.isArray(value) || value.length !== 2)
          fail(
            "MOD_LIMIT_SCHEMA",
            "Expected a card reference and quantity",
            location,
          );
        value = [numberRef(value[0], { ...location, pointer: "/0" }), value[1]];
      }
      const identity = `${e.packageId}:${e.kind}:${target}`;
      const previous = writers.get(identity);
      const fields = writtenFields(patchFields ?? value);
      const priorFields = fieldWriters.get(identity) ?? new Map();
      for (const field of fields)
        for (const [prior, writer] of priorFields) {
          if (
            fieldsOverlap(field, prior) &&
            (e.operation !== "override" ||
              !e.resolves.includes(writer.mod) ||
              !ancestors(m.id, writer.mod))
          )
            fail(
              "MOD_OVERRIDE_CONFLICT",
              `Ambiguous writes to ${identity}${field}; explicitly depend on and resolve ${writer.mod}`,
              { ...location, pointer: patchFields ? `/fields${field}` : field },
              writer.location,
            );
        }
      for (const resolved of e.resolves)
        if (!ancestors(m.id, resolved))
          fail(
            "MOD_RESOLUTION_DEPENDENCY",
            `Resolution requires dependency ${resolved}`,
            location,
          );
      if (e.kind === "config") {
        if (e.operation !== "override" || e.id !== "config")
          fail(
            "MOD_OPERATION_INVALID",
            "Config requires an explicit override",
            location,
          );
        ensureMutablePack(packIndex).config = value;
        dirtyConfig.add(packIndex);
      } else {
        const indexMap = getEntityIndex(packIndex, e.kind);
        const index = indexMap.get(target);
        if ((e.operation === "add") === (index !== undefined))
          fail(
            e.operation === "add" ? "MOD_ENTITY_EXISTS" : "MOD_TARGET_MISSING",
            `Invalid ${e.operation} target ${identity}`,
            location,
            previous?.location,
          );
        if (entityIdentity(e.kind, value) !== target)
          fail(
            "MOD_IDENTITY_CHANGED",
            `Entity ID must equal ${target}`,
            location,
          );
        const list = ensureMutableList(packIndex, e.kind);
        if (index !== undefined) {
          list[index] = value;
          markDirty(packIndex, e.kind, index);
        } else {
          const nextIndex = list.length;
          list.push(value);
          indexMap.set(target, nextIndex);
          markDirty(packIndex, e.kind, nextIndex);
        }
      }
      writers.set(identity, { mod: m.id, location });
      for (const field of fields)
        for (const prior of priorFields.keys())
          if (prior === field || prior.startsWith(`${field}/`))
            priorFields.delete(prior);
      for (const field of fields)
        priorFields.set(field, {
          mod: m.id,
          location: {
            ...location,
            pointer: patchFields ? `/fields${field}` : field,
          },
        });
      fieldWriters.set(identity, priorFields);
    }
    for (const [index, mapping] of m.media.entries()) {
      const location = source(m.id, "mod.json", `/media/${index}`);
      const packIndex = packIndexById.get(mapping.packageId);
      if (packIndex === undefined)
        fail(
          "MOD_TARGET_MISSING",
          `Missing media package ${mapping.packageId}`,
          location,
        );
      if (!pinnedBaseIds.has(mapping.packageId))
        fail(
          "MOD_BASE_UNDECLARED",
          `Declare the exact base version for ${mapping.packageId}`,
          source(m.id, "mod.json", "/base"),
        );
      const identity = `${mapping.packageId}:media:${mapping.id}`,
        previous = writers.get(identity);
      if (
        previous &&
        (mapping.operation !== "override" ||
          !mapping.resolves.includes(previous.mod) ||
          !ancestors(m.id, previous.mod))
      )
        fail(
          "MOD_OVERRIDE_CONFLICT",
          `Ambiguous media mapping ${identity}`,
          location,
          previous.location,
        );
      for (const resolved of mapping.resolves)
        if (!ancestors(m.id, resolved))
          fail(
            "MOD_RESOLUTION_DEPENDENCY",
            `Resolution requires dependency ${resolved}`,
            location,
          );
      const indexMap = getEntityIndex(packIndex, "media");
      const existing = indexMap.get(mapping.id);
      if ((mapping.operation === "add") === (existing !== undefined))
        fail(
          "MOD_OPERATION_INVALID",
          `Invalid ${mapping.operation} media target`,
          location,
        );
      const value = { id: mapping.id, path: mapping.path, mime: mapping.mime };
      const mappings = ensureMutableList(packIndex, "media");
      if (existing !== undefined) {
        mappings[existing] = value;
        markDirty(packIndex, "media", existing);
      } else {
        const nextIndex = mappings.length;
        mappings.push(value);
        indexMap.set(mapping.id, nextIndex);
        markDirty(packIndex, "media", nextIndex);
      }
      writers.set(identity, { mod: m.id, location });
      mediaOwners.set(identity, {
        modId: m.id,
        packageId: mapping.packageId,
        id: mapping.id,
      });
    }
  }
  const errors: StartupDiagnostic[] = [];
  for (let packIndex = 0; packIndex < packs.length; packIndex += 1) {
    const dirty = dirtyIndices.get(packIndex);
    const hasDirtyConfig = dirtyConfig.has(packIndex);
    if (!hasDirtyConfig && !dirty) continue;
    const pack = packs[packIndex]!;
    try {
      if (hasDirtyConfig) validateSnapshotConfig(pack.manifest, pack.config);
      if (dirty?.cards?.size) {
        if (pack.cards.length > SNAPSHOT_ARRAY_CAPS.cards)
          throw new SnapshotFailure("SNAPSHOT_SIZE", "/cards");
        for (const idx of sortedIndices(dirty.cards))
          validateSnapshotCard(pack.cards[idx], idx);
      }
      if (dirty?.scripts?.size) {
        if (pack.scripts.length > SNAPSHOT_ARRAY_CAPS.scripts)
          throw new SnapshotFailure("SNAPSHOT_SIZE", "/scripts");
        for (const idx of sortedIndices(dirty.scripts))
          validateSnapshotScript(pack.scripts[idx], idx);
        validateSnapshotScriptBytes(pack.scripts);
      }
      if (dirty?.sets?.size) {
        if (pack.sets.length > SNAPSHOT_ARRAY_CAPS.sets)
          throw new SnapshotFailure("SNAPSHOT_SIZE", "/sets");
        for (const idx of sortedIndices(dirty.sets))
          validateSnapshotSet(pack.sets[idx], idx);
      }
      if (dirty?.decks?.size) {
        if (pack.decks.length > SNAPSHOT_ARRAY_CAPS.decks)
          throw new SnapshotFailure("SNAPSHOT_SIZE", "/decks");
        for (const idx of sortedIndices(dirty.decks))
          validateSnapshotDeck(pack.decks[idx], idx);
      }
      if (dirty?.opponents?.size) {
        if (pack.opponents.length > SNAPSHOT_ARRAY_CAPS.opponents)
          throw new SnapshotFailure("SNAPSHOT_SIZE", "/opponents");
        const deckIds = getEntityIndex(packIndex, "decks");
        for (const idx of sortedIndices(dirty.opponents))
          validateSnapshotOpponent(pack.opponents[idx], idx, deckIds);
      }
      if (dirty?.limits?.size) {
        if (pack.limits.length > SNAPSHOT_ARRAY_CAPS.limits)
          throw new SnapshotFailure("SNAPSHOT_SCHEMA", "/limits");
        for (const idx of sortedIndices(dirty.limits))
          validateSnapshotLimit(pack.limits[idx], idx);
      }
      if (dirty?.stories?.size) {
        if (pack.stories.length > SNAPSHOT_ARRAY_CAPS.stories)
          throw new SnapshotFailure("SNAPSHOT_SIZE", "/stories");
        for (const idx of sortedIndices(dirty.stories))
          validateSnapshotStory(pack.stories[idx], idx);
      }
      if (dirty?.media?.size) {
        if (pack.media.length > SNAPSHOT_ARRAY_CAPS.media)
          throw new SnapshotFailure("SNAPSHOT_SIZE", "/media");
        for (const idx of sortedIndices(dirty.media))
          validateSnapshotMedia(pack.media[idx], idx);
      }
    } catch (error) {
      const pointer = error instanceof SnapshotFailure ? error.pointer : "";
      const [, kind, index, ...suffix] = pointer.split("/");
      const row =
        kind &&
        kind in pack &&
        Array.isArray(pack[kind as keyof CriticalSnapshot])
          ? ((pack[kind as keyof CriticalSnapshot] as readonly unknown[])[
              Number(index)
            ] as Record<string, unknown> | undefined)
          : undefined;
      const identity =
        kind === "cards"
          ? (row?.definition as { code?: number } | undefined)?.code
          : kind === "scripts"
            ? row?.name
            : kind === "stories"
              ? row?.contentId
              : kind === "limits"
                ? (row as unknown as unknown[] | undefined)?.[0]
                : kind === "config"
                  ? "config"
                  : row?.id;
      const key = `${pack.manifest.packageId}:${kind}:${identity}`;
      const field = `/${suffix.join("/")}`;
      const fieldWriter = [...(fieldWriters.get(key)?.entries() ?? [])].find(
        ([written]) => fieldsOverlap(written, field),
      )?.[1];
      const writer = fieldWriter ?? writers.get(key);
      const location = writer
        ? {
            ...writer.location,
            pointer: fieldWriter
              ? (fieldWriter.location.pointer ?? "")
              : suffix.length
                ? `/${suffix.join("/")}`
                : "",
          }
        : { file: `${pack.manifest.packageId}/critical.json`, pointer };
      errors.push(
        diagnostic(
          error instanceof SnapshotFailure ? error.code : "MOD_SCHEMA",
          error instanceof Error ? error.message : String(error),
          location,
        ),
      );
    }
  }
  let cachedAllScripts: Set<string> | null = null;
  function getAllScripts(): Set<string> {
    if (!cachedAllScripts) {
      cachedAllScripts = new Set<string>();
      for (let i = 0; i < packs.length; i += 1) {
        const scripts = packs[i]!.scripts;
        for (let j = 0; j < scripts.length; j += 1) {
          cachedAllScripts.add(scripts[j]!.name);
        }
      }
    }
    return cachedAllScripts;
  }
  for (let packIndex = 0; packIndex < packs.length; packIndex += 1) {
    const dirty = dirtyIndices.get(packIndex);
    const hasDirtyConfig = dirtyConfig.has(packIndex);
    if (!hasDirtyConfig && !dirty) continue;
    const pack = packs[packIndex]!;
    if (dirty?.decks?.size) {
      for (const idx of sortedIndices(dirty.decks)) {
        const deck = pack.decks[idx];
        if (!deck || typeof deck !== "object") continue;
        for (const zone of [deck.main, deck.extra, deck.side]) {
          if (!Array.isArray(zone)) continue;
          for (const code of zone)
            if (!codes.has(code))
              errors.push(
                diagnostic(
                  "MOD_REFERENCE_MISSING",
                  `Deck ${deck.id} refers to missing card ${code}`,
                  writers.get(`${pack.manifest.packageId}:decks:${deck.id}`)
                    ?.location ?? {
                    file: `${pack.manifest.packageId}/critical.json`,
                    pointer: "/decks",
                  },
                ),
              );
        }
      }
    }
    if (dirty?.sets?.size) {
      for (const idx of sortedIndices(dirty.sets)) {
        const set = pack.sets[idx];
        if (!set || typeof set !== "object" || !Array.isArray(set.cards))
          continue;
        for (const card of set.cards)
          if (!codes.has(card.code))
            errors.push(
              diagnostic(
                "MOD_REFERENCE_MISSING",
                `Set ${set.id} refers to missing card ${card.code}`,
                writers.get(`${pack.manifest.packageId}:sets:${set.id}`)
                  ?.location ?? {
                  file: `${pack.manifest.packageId}/critical.json`,
                  pointer: "/sets",
                },
              ),
            );
      }
    }
    if (
      hasDirtyConfig &&
      pack.config &&
      typeof pack.config === "object" &&
      "requiredScripts" in pack.config &&
      pack.config.requiredScripts &&
      Array.isArray(pack.config.requiredScripts.cards) &&
      Array.isArray(pack.config.requiredScripts.globals)
    ) {
      const allScripts = getAllScripts();
      for (const name of [
        ...pack.config.requiredScripts.cards,
        ...pack.config.requiredScripts.globals,
      ])
        if (!allScripts.has(name))
          errors.push(
            diagnostic(
              "MOD_SCRIPT_MISSING",
              `Required script ${name} is missing`,
              {
                file: `${pack.manifest.packageId}/critical.json`,
                pointer: "/config/requiredScripts",
              },
            ),
          );
    }
    if (dirty?.cards?.size) {
      const allScripts = getAllScripts();
      for (const idx of sortedIndices(dirty.cards)) {
        const c = pack.cards[idx];
        if (!c || typeof c !== "object" || !c.definition) continue;
        if (
          (c.definition.type & 32) !== 0 &&
          !allScripts.has(`c${c.definition.code}.lua`) &&
          c.definition.alias === 0
        )
          errors.push(
            diagnostic(
              "MOD_SCRIPT_MISSING",
              `Effect card ${c.definition.code} has no script`,
              writers.get(
                `${pack.manifest.packageId}:cards:${c.definition.code}`,
              )!.location,
            ),
          );
      }
    }
  }
  if (errors.length) throw new ModCompositionFailure(errors);
  const requiredMods = ordered.map((m) => ({
    id: m.manifest.id,
    version: m.manifest.version,
    sha256: m.sha256,
  }));
  const composition: ContentComposition = {
    identity: hash(
      JSON.stringify({ base: [...baseIdentities].sort(), mods: requiredMods }),
    ),
    requiredMods,
  };
  return {
    packs,
    composition,
    allocatedCodes: allocated,
    mediaOwners: [...mediaOwners.values()],
  };
}
