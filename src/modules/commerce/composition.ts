import type { CanonicalSet, CommerceContent } from "./content.ts";
import {
  exact,
  reference,
  validCanonicalSet,
  validateCommerce,
} from "./validation.ts";

const KINDS = ["sets", "economies", "boosters", "shops"] as const;
type Kind = (typeof KINDS)[number];
type Bundle = CommerceContent & { readonly sets?: readonly CanonicalSet[] };
const MOD_KEYS = [
  "id",
  "apiVersion",
  "baseVersion",
  "dependencies",
  "additions",
  "overrides",
] as const;
const ADDITION_KEYS = ["kind", "value"] as const;
const OVERRIDE_KEYS = ["kind", "targetId", "replace", "overrides"] as const;
const EN_COLLATOR = new Intl.Collator("en");

export interface CommerceReferences {
  readonly setIds: readonly string[];
  readonly commerce: CommerceContent;
}

function validateSetsAndCollectIds(
  sets: readonly CanonicalSet[] | undefined,
  dirtySetIds: ReadonlySet<string> | null,
): Set<string> | null {
  if (sets === undefined) return null;
  if (!Array.isArray(sets) || sets.length > 10000) return null;
  const setIds = new Set<string>();
  let totalCards = 0;
  for (let i = 0; i < sets.length; i++) {
    const set = sets[i]!;
    if (
      (dirtySetIds === null || dirtySetIds.has(set.id)) &&
      !validCanonicalSet(set)
    )
      return null;
    if (setIds.has(set.id)) return null;
    setIds.add(set.id);
    totalCards += set.cards.length;
    if (totalCards > 1000000) return null;
  }
  return setIds;
}

function validBundleCommerce(
  value: Bundle,
  setIds: Set<string> | null,
  references?: CommerceReferences,
): boolean {
  const commerce = {
    schemaVersion: value.schemaVersion,
    economies: value.economies,
    boosters: value.boosters,
    shops: value.shops,
  };
  const combined = references
    ? {
        schemaVersion: 1 as const,
        economies: [...references.commerce.economies, ...commerce.economies],
        boosters: [...references.commerce.boosters, ...commerce.boosters],
        shops: [...references.commerce.shops, ...commerce.shops],
      }
    : commerce;
  let allowedSetIds: Set<string> | undefined;
  if (setIds !== null || references !== undefined) {
    allowedSetIds = new Set<string>(setIds ?? []);
    if (references !== undefined) {
      for (let i = 0; i < references.setIds.length; i++)
        allowedSetIds.add(references.setIds[i]!);
    }
  }
  return validateCommerce(combined, allowedSetIds);
}

function cloneCanonicalSet(set: CanonicalSet): CanonicalSet {
  const len = set.cards.length;
  const cards = new Array<CanonicalSet["cards"][number]>(len);
  for (let i = 0; i < len; i++) {
    const c = set.cards[i]!;
    cards[i] = {
      cardCode: c.cardCode,
      printingCode: c.printingCode,
      rarity: c.rarity,
      sourceRarity: c.sourceRarity,
      sourceRarityCode: c.sourceRarityCode,
    };
  }
  return {
    id: set.id,
    name: set.name,
    releaseYear: set.releaseYear,
    imageAssetPath: set.imageAssetPath,
    cards,
  };
}

function cloneBundle<T extends Bundle>(base: T): T {
  const commerceClone = structuredClone({
    schemaVersion: base.schemaVersion,
    economies: base.economies,
    boosters: base.boosters,
    shops: base.shops,
  });
  if (base.sets === undefined) return commerceClone as T;
  const sets = new Array<CanonicalSet>(base.sets.length);
  for (let i = 0; i < base.sets.length; i++) {
    sets[i] = cloneCanonicalSet(base.sets[i]!);
  }
  return { ...commerceClone, sets } as unknown as T;
}

export class ContentDiagnostic extends Error {
  readonly code: string;
  readonly source: string;
  readonly pointer: string;
  readonly related: readonly string[];
  constructor(
    code: string,
    source: string,
    pointer: string,
    related: readonly string[] = [],
  ) {
    super(`${code}: ${source}${pointer}`);
    this.code = code;
    this.source = source;
    this.pointer = pointer;
    this.related = related;
  }
}
function fail(
  code: string,
  mod: string,
  pointer: string,
  related: readonly string[] = [],
): never {
  throw new ContentDiagnostic(code, mod, pointer, related);
}
/** Pure candidate compilation: input objects are never changed, including on failure. */
export function composeContent<T extends Bundle>(
  base: T,
  rawMods: readonly unknown[],
  baseVersion: string,
  references?: CommerceReferences,
): T {
  const baseSetIds =
    base.sets === undefined ? null : validateSetsAndCollectIds(base.sets, null);
  if (
    (base.sets !== undefined && baseSetIds === null) ||
    !validBundleCommerce(base, baseSetIds, references)
  )
    fail("CONTENT_INVALID", "base", "");
  if (rawMods.length > 256) fail("MOD_LIMIT", "mods", "");
  const mods = new Map<string, Record<string, unknown>>();
  for (const raw of rawMods) {
    if (
      !exact(raw, MOD_KEYS) ||
      !reference(raw.id) ||
      raw.apiVersion !== 1 ||
      raw.baseVersion !== baseVersion ||
      !Array.isArray(raw.dependencies) ||
      raw.dependencies.length > 256 ||
      !raw.dependencies.every(reference) ||
      new Set(raw.dependencies).size !== raw.dependencies.length ||
      !Array.isArray(raw.additions) ||
      raw.additions.length > 10000 ||
      !Array.isArray(raw.overrides) ||
      raw.overrides.length > 10000
    )
      fail("MOD_INVALID", "mods", "");
    if (mods.has(raw.id)) fail("MOD_DUPLICATE", raw.id, "/id");
    mods.set(raw.id, raw);
  }
  const ordered: string[] = [],
    visiting = new Set<string>(),
    visited = new Set<string>();
  const closure = new Map<string, Set<string>>();
  function visit(id: string): void {
    if (visiting.has(id)) fail("MOD_DEPENDENCY_CYCLE", id, "/dependencies");
    if (visited.has(id)) return;
    const mod = mods.get(id);
    if (!mod) fail("MOD_DEPENDENCY_MISSING", id, "/dependencies");
    visiting.add(id);
    const ancestors = new Set<string>();
    for (const dependency of [...(mod.dependencies as string[])].sort()) {
      visit(dependency);
      ancestors.add(dependency);
      for (const transitive of closure.get(dependency)!)
        ancestors.add(transitive);
    }
    closure.set(id, ancestors);
    visiting.delete(id);
    visited.add(id);
    ordered.push(id);
  }
  for (const id of [...mods.keys()].sort()) visit(id);
  const candidate = cloneBundle(base);
  const entities = new Map<Kind, Map<string, Record<string, unknown>>>();
  for (const kind of KINDS)
    entities.set(
      kind,
      new Map(
        (candidate[kind] ?? []).map((entity) => [
          entity.id,
          entity as unknown as Record<string, unknown>,
        ]),
      ),
    );
  const writes = new Map<string, string>();
  const owners = new Map<string, string>();
  const dirtySetIds = new Set<string>();
  for (const id of ordered) {
    const mod = mods.get(id)!;
    for (const [index, addition] of (mod.additions as unknown[]).entries()) {
      if (
        !exact(addition, ADDITION_KEYS) ||
        !KINDS.includes(addition.kind as Kind) ||
        typeof addition.value !== "object" ||
        addition.value === null ||
        Array.isArray(addition.value) ||
        !reference((addition.value as Record<string, unknown>).id)
      )
        fail("MOD_ADDITION_INVALID", id, `/additions/${index}`);
      const entity = structuredClone(addition.value) as Record<
        string,
        unknown
      > & { id: string };
      const map = entities.get(addition.kind as Kind)!;
      if (map.has(entity.id))
        fail("MOD_DUPLICATE_ENTITY", id, `/additions/${index}/value/id`);
      if (addition.kind === "sets" && base.sets === undefined)
        fail("MOD_ADDITION_INVALID", id, `/additions/${index}/kind`);
      map.set(entity.id, entity);
      owners.set(`${addition.kind}:${entity.id}`, id);
      if (addition.kind === "sets") dirtySetIds.add(entity.id);
      for (const key of Object.keys(entity))
        writes.set(`${addition.kind}:${entity.id}:${key}`, id);
    }
    for (const [index, override] of (mod.overrides as unknown[]).entries()) {
      const pointer = `/overrides/${index}`;
      if (
        !exact(override, OVERRIDE_KEYS) ||
        !KINDS.includes(override.kind as Kind) ||
        !reference(override.targetId) ||
        typeof override.replace !== "object" ||
        override.replace === null ||
        Array.isArray(override.replace) ||
        !Array.isArray(override.overrides) ||
        !override.overrides.every(reference) ||
        new Set(override.overrides).size !== override.overrides.length
      )
        fail("MOD_OVERRIDE_INVALID", id, pointer);
      if (
        !(override.overrides as string[]).every((prior) =>
          closure.get(id)!.has(prior),
        )
      )
        fail("MOD_OVERRIDE_ORDER", id, pointer);
      const entity = entities
        .get(override.kind as Kind)!
        .get(override.targetId);
      const owner = owners.get(`${override.kind}:${override.targetId}`);
      if (owner !== undefined && owner !== id && !closure.get(id)!.has(owner))
        fail("MOD_OVERRIDE_ORDER", id, pointer, [owner]);
      if (!entity) fail("MOD_OVERRIDE_TARGET_MISSING", id, pointer);
      for (const [field, value] of Object.entries(override.replace)) {
        if (field === "id" || !Object.hasOwn(entity, field))
          fail("MOD_OVERRIDE_FIELD", id, `${pointer}/replace/${field}`);
        const key = `${override.kind}:${override.targetId}:${field}`,
          previous = writes.get(key);
        if (
          previous !== undefined &&
          (previous === id ||
            !(override.overrides as string[]).includes(previous))
        )
          fail("MOD_OVERRIDE_CONFLICT", id, `${pointer}/replace/${field}`, [
            previous,
          ]);
        entity[field] = structuredClone(value);
        writes.set(key, id);
      }
      if (override.kind === "sets") dirtySetIds.add(override.targetId);
    }
  }
  for (const kind of KINDS)
    if (kind !== "sets" || base.sets !== undefined)
      (candidate as unknown as Record<string, unknown>)[kind] = [
        ...entities.get(kind)!.values(),
      ].sort((a, b) => EN_COLLATOR.compare(String(a.id), String(b.id)));
  const finalSetIds =
    candidate.sets === undefined
      ? null
      : validateSetsAndCollectIds(candidate.sets, dirtySetIds);
  if (
    (candidate.sets !== undefined && finalSetIds === null) ||
    !validBundleCommerce(candidate, finalSetIds, references)
  )
    fail("CONTENT_INVALID", ordered.at(-1) ?? "base", "");
  return candidate;
}
