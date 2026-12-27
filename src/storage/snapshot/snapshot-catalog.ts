import { cardCode, type CardDefinition } from "../../cards/index.ts";
import { mergeCommerce } from "../../modules/index.ts";
import type { CardLibraryConfig } from "../contracts/package-payloads.ts";
import type {
  CriticalSnapshot,
  LocalizedCardText,
  MediaMapping,
  SnapshotCard,
} from "../contracts/critical-snapshot.ts";
import type { PackageId, StorageResult } from "../contracts/package.ts";
import type {
  ContentQueries,
  ContentQuery,
  QueryMap,
} from "../contracts/storage-client.ts";
import { validQuery } from "../contracts/validate-content-query.ts";

export type ResidentAssetReader = (
  packageId: PackageId,
  mapping: MediaMapping,
  signal: AbortSignal,
) => Promise<QueryMap["asset"]>;

export type ConditionalAssetReader = (
  packageId: PackageId,
  mapping: MediaMapping,
  signal: AbortSignal,
  ifNoneMatch?: string | null,
) => Promise<
  | { readonly kind: "not-modified"; readonly revision: string }
  | {
      readonly kind: "asset";
      readonly asset: NonNullable<QueryMap["asset"]>;
      readonly revision: string | null;
    }
  | { readonly kind: "missing" }
>;

const EMPTY_NUMBERS: readonly number[] = Object.freeze([]);
const EMPTY_STRINGS: readonly string[] = Object.freeze([]);
const RACE_PATTERN = /^(0|[1-9][0-9]*)$/;

function isAscii(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    if (value.charCodeAt(i) > 0x7f) return false;
  }
  return true;
}
interface Catalog {
  readonly cards: ReadonlyMap<string, QueryMap["cards"]>;
  readonly search: ReadonlyMap<
    string,
    readonly { readonly name: string; readonly code: number }[]
  >;
  readonly scripts: QueryMap["scripts"];
  readonly sets: QueryMap["sets"];
}

interface RetainedPack {
  readonly config: CriticalSnapshot["config"];
  readonly decks: CriticalSnapshot["decks"];
  readonly opponents: CriticalSnapshot["opponents"];
  readonly limits: CriticalSnapshot["limits"];
  readonly stories: CriticalSnapshot["stories"];
  readonly setImages: ReadonlyMap<string, string>;
}

interface PreparedCatalogState {
  readonly byId: ReadonlyMap<PackageId, RetainedPack>;
  readonly merged: Catalog;
  readonly perPack: ReadonlyMap<PackageId, Catalog>;
  readonly media: ReadonlyMap<PackageId, ReadonlyMap<string, MediaMapping>>;
  readonly cardOwners: ReadonlyMap<number, PackageId>;
  readonly setOwners: ReadonlyMap<string, PackageId>;
  readonly libraryConfig: CardLibraryConfig | null;
}

function requireSafeInt(value: unknown, minimum = 0): number {
  if (
    typeof value !== "number" ||
    !Number.isSafeInteger(value) ||
    value < minimum
  )
    throw new Error("CARDS_INVALID_DEFINITION");
  return value;
}

function buildCardDefinition(
  def: SnapshotCard["definition"],
  text: LocalizedCardText,
): CardDefinition {
  if (def === null || typeof def !== "object" || Array.isArray(def))
    throw new Error("CARDS_INVALID_DEFINITION");
  const code = cardCode(requireSafeInt(def.code, 1));
  if (typeof def.race !== "string" || !RACE_PATTERN.test(def.race))
    throw new Error("CARDS_INVALID_DEFINITION");
  if (!Array.isArray(def.setcodes) || !Array.isArray(text.strings))
    throw new Error("CARDS_INVALID_DEFINITION");
  let setcodes: readonly number[];
  if (def.setcodes.length === 0) {
    setcodes = EMPTY_NUMBERS;
  } else {
    const copy = new Array<number>(def.setcodes.length);
    for (let i = 0; i < def.setcodes.length; i += 1) {
      copy[i] = requireSafeInt(def.setcodes[i]);
    }
    setcodes = Object.freeze(copy);
  }
  let strings: readonly string[];
  if (text.strings.length === 0) {
    strings = EMPTY_STRINGS;
  } else {
    const copy = new Array<string>(text.strings.length);
    for (let i = 0; i < text.strings.length; i += 1) {
      const item = text.strings[i];
      if (typeof item !== "string") throw new Error("CARDS_INVALID_DEFINITION");
      copy[i] = item;
    }
    strings = Object.freeze(copy);
  }
  if (typeof text.name !== "string" || typeof text.description !== "string")
    throw new Error("CARDS_INVALID_DEFINITION");
  return Object.freeze({
    code,
    alias: requireSafeInt(def.alias),
    setcodes,
    type: requireSafeInt(def.type),
    level: requireSafeInt(def.level),
    attribute: requireSafeInt(def.attribute),
    race: def.race,
    attack: requireSafeInt(def.attack, -Number.MAX_SAFE_INTEGER),
    defense: requireSafeInt(def.defense, -Number.MAX_SAFE_INTEGER),
    lscale: requireSafeInt(def.lscale),
    rscale: requireSafeInt(def.rscale),
    linkMarker: requireSafeInt(def.linkMarker),
    scope: requireSafeInt(def.scope),
    name: text.name,
    description: text.description,
    strings,
    images: Object.freeze({
      full: Object.freeze({ code, variant: "full" }),
      cropped: Object.freeze({ code, variant: "cropped" }),
    }),
  });
}

function cardDefinitionsEqual(a: CardDefinition, b: CardDefinition): boolean {
  if (
    a.code !== b.code ||
    a.alias !== b.alias ||
    a.type !== b.type ||
    a.level !== b.level ||
    a.attribute !== b.attribute ||
    a.race !== b.race ||
    a.attack !== b.attack ||
    a.defense !== b.defense ||
    a.lscale !== b.lscale ||
    a.rscale !== b.rscale ||
    a.linkMarker !== b.linkMarker ||
    a.scope !== b.scope ||
    a.name !== b.name ||
    a.description !== b.description ||
    a.setcodes.length !== b.setcodes.length ||
    a.strings.length !== b.strings.length
  )
    return false;
  for (let i = 0; i < a.setcodes.length; i += 1) {
    if (a.setcodes[i] !== b.setcodes[i]) return false;
  }
  for (let i = 0; i < a.strings.length; i += 1) {
    if (a.strings[i] !== b.strings[i]) return false;
  }
  return true;
}

function buildCatalog(packs: readonly CriticalSnapshot[]): Catalog {
  const localeRows = new Map<string, Map<number, QueryMap["cards"][number]>>();
  const scripts = new Map<string, QueryMap["scripts"][number]>();
  const sets = new Map<string, QueryMap["sets"][number]>();
  for (const pack of packs) {
    for (const card of pack.cards)
      for (const text of card.texts) {
        let locale = localeRows.get(text.locale);
        if (!locale) {
          locale = new Map();
          localeRows.set(text.locale, locale);
        }
        const definition = buildCardDefinition(card.definition, text);
        const previous = locale.get(definition.code);
        if (previous) {
          if (!cardDefinitionsEqual(previous, definition))
            throw new Error("PACKAGE_IDENTITY_CONFLICT");
        } else {
          locale.set(definition.code, definition);
        }
      }
    for (const script of pack.scripts) {
      const previous = scripts.get(script.name);
      if (previous && previous.source !== script.source)
        throw new Error("PACKAGE_IDENTITY_CONFLICT");
      if (!previous) scripts.set(script.name, script);
    }
    for (const set of pack.sets) {
      const semantic = Object.freeze({
        id: set.id,
        name: set.name,
        releaseYear: set.releaseYear,
        cards: set.cards,
      });
      const previous = sets.get(set.id);
      if (previous && JSON.stringify(previous) !== JSON.stringify(semantic))
        throw new Error("PACKAGE_IDENTITY_CONFLICT");
      if (!previous) sets.set(set.id, semantic);
    }
  }
  const cards = new Map<string, QueryMap["cards"]>(),
    search = new Map<string, readonly { name: string; code: number }[]>();
  for (const [locale, rows] of localeRows) {
    const ordered = Object.freeze(
      [...rows.values()].sort((a, b) => a.code - b.code),
    );
    cards.set(locale, ordered);
    const searchEntries = new Array<{ name: string; code: number }>(
      ordered.length,
    );
    for (let i = 0; i < ordered.length; i += 1) {
      const card = ordered[i]!;
      searchEntries[i] = { name: normalize(card.name), code: card.code };
    }
    searchEntries.sort((a, b) => compare(a.name, b.name) || a.code - b.code);
    search.set(locale, Object.freeze(searchEntries));
  }
  return {
    cards,
    search,
    scripts: Object.freeze(
      [...scripts.values()].sort((a, b) => compare(a.name, b.name)),
    ),
    sets: Object.freeze([...sets.values()].sort((a, b) => compare(a.id, b.id))),
  };
}

/**
 * Isolate raw snapshot extraction in a separate frame so closures returned by
 * `createSnapshotCatalog` cannot retain `packs`, `libraries`, or stripped arrays
 * in V8's shared closure context.
 */
function prepareCatalogState(
  packs: readonly CriticalSnapshot[],
): PreparedCatalogState {
  const byId = new Map<PackageId, RetainedPack>();
  const media = new Map<PackageId, ReadonlyMap<string, MediaMapping>>();
  const libraries: CriticalSnapshot[] = [];
  for (const p of packs) {
    const setImages = new Map<string, string>();
    for (const set of p.sets) {
      if (set.imageAssetPath) setImages.set(set.id, set.imageAssetPath);
    }
    byId.set(p.manifest.packageId, {
      config: p.config,
      decks: p.decks,
      opponents: p.opponents,
      limits: p.limits,
      stories: p.stories,
      setImages,
    });
    const packMedia = new Map<string, MediaMapping>();
    for (const m of p.media) packMedia.set(m.id, m);
    media.set(p.manifest.packageId, packMedia);
    if (p.manifest.packageType === "card-library") libraries.push(p);
  }
  libraries.sort((a, b) => compare(a.manifest.packageId, b.manifest.packageId));
  const merged = buildCatalog(libraries);
  const perPack = new Map<PackageId, Catalog>();
  for (const p of libraries) {
    perPack.set(
      p.manifest.packageId,
      libraries.length === 1 ? merged : buildCatalog([p]),
    );
  }
  const cardOwners = new Map<number, PackageId>(),
    setOwners = new Map<string, PackageId>();
  const configs: CardLibraryConfig[] = [];
  for (const p of libraries) {
    configs.push(p.config as CardLibraryConfig);
    for (const c of p.cards)
      if (!cardOwners.has(c.definition.code))
        cardOwners.set(c.definition.code, p.manifest.packageId);
    for (const s of p.sets)
      if (!setOwners.has(s.id)) setOwners.set(s.id, p.manifest.packageId);
  }
  const libraryConfig = configs.length
    ? Object.freeze({
        ...configs[0]!,
        ...(configs.some((c) => c.commerce)
          ? {
              commerce: mergeCommerce(
                configs.flatMap((c) => (c.commerce ? [c.commerce] : [])),
              ),
            }
          : {}),
        locales: [...new Set(configs.flatMap((c) => c.locales))],
        requiredScripts: {
          cards: [
            ...new Set(configs.flatMap((c) => c.requiredScripts.cards)),
          ].sort(),
          globals: [
            ...new Set(configs.flatMap((c) => c.requiredScripts.globals)),
          ].sort(),
        },
      })
    : null;
  return {
    byId,
    merged,
    perPack,
    media,
    cardOwners,
    setOwners,
    libraryConfig,
  };
}

function createCatalogQueries(
  state: PreparedCatalogState,
  assets: ResidentAssetReader,
  executable: ReadonlyMap<string, NonNullable<QueryMap["asset"]>>,
  revision?: (
    packageId: PackageId,
    mapping: MediaMapping,
    signal: AbortSignal,
  ) => Promise<string | null>,
  readMedia?: ConditionalAssetReader,
): ContentQueries {
  const { byId, merged, perPack, media, cardOwners, setOwners, libraryConfig } =
    state;
  async function asset(
    packageId: PackageId,
    logical: string,
    signal: AbortSignal,
  ): Promise<QueryMap["asset"]> {
    const retained = executable.get(`${packageId}:${logical}`);
    if (retained) return retained;
    const mapping = media.get(packageId)?.get(logical);
    return mapping ? assets(packageId, mapping, signal) : null;
  }
  function resolveMediaTarget(
    request: Extract<ContentQuery, { kind: "asset" | "set-image" }>,
  ): { owner: PackageId; logical: string; mapping: MediaMapping } | null {
    let owner: PackageId | undefined;
    let logical: string | undefined;
    if (request.kind === "asset") {
      const match = /^cards\/(?:full|cropped)\/([0-9]+)\.jpg$/.exec(
        request.path,
      );
      owner =
        request.packageId === "card-library" && match
          ? (cardOwners.get(Number(match[1])) ?? request.packageId)
          : request.packageId;
      logical = request.path;
    } else {
      owner = setOwners.get(request.setId);
      logical = owner
        ? byId.get(owner)?.setImages.get(request.setId)
        : undefined;
    }
    const mapping =
      owner && logical ? media.get(owner)?.get(logical) : undefined;
    return owner && logical && mapping ? { owner, logical, mapping } : null;
  }
  return {
    ...(revision
      ? ({
          async mediaRevision(request, signal) {
            signal.throwIfAborted();
            const target = resolveMediaTarget(request);
            return target
              ? revision(target.owner, target.mapping, signal)
              : null;
          },
        } satisfies Pick<ContentQueries, "mediaRevision">)
      : {}),
    ...(readMedia
      ? ({
          async readMedia(request, signal, ifNoneMatch) {
            signal.throwIfAborted();
            const target = resolveMediaTarget(request);
            if (!target) return { kind: "missing" };
            const retained = executable.get(
              `${target.owner}:${target.logical}`,
            );
            if (retained)
              return { kind: "asset", asset: retained, revision: "retained" };
            return readMedia(target.owner, target.mapping, signal, ifNoneMatch);
          },
        } satisfies Pick<ContentQueries, "readMedia">)
      : {}),
    async query<Q extends ContentQuery>(
      request: Q,
      signal: AbortSignal,
    ): Promise<StorageResult<QueryMap[Q["kind"]]>> {
      if (signal.aborted) return failure("OPERATION_CANCELLED");
      if (!validQuery(request)) return failure("RPC_INVALID");
      const module = request.kind === "module-query" ? request.packageId : null;
      const q = request.kind === "module-query" ? request.query : request;
      const catalog = module ? perPack.get(module) : merged;
      const packageId =
        module ?? ("packageId" in q ? q.packageId : "card-library");
      const pack = byId.get(packageId);
      if (!pack || !catalog) return failure("PACKAGE_NOT_FOUND");
      let value: unknown;
      switch (q.kind) {
        case "cards": {
          const cards = catalog.cards.get(q.locale) ?? [];
          const start = lowerBound(cards, (c) => c.code <= q.afterCode);
          value = cards.slice(start, start + q.limit);
          break;
        }
        case "card-search": {
          const index = catalog.search.get(q.locale) ?? [],
            prefix = normalize(q.prefix);
          const start = lowerBound(index, (entry) => entry.name < prefix);
          const result = [];
          for (
            let i = start;
            i < index.length && result.length < q.limit;
            i++
          ) {
            const entry = index[i]!;
            if (!entry.name.startsWith(prefix)) break;
            result.push(entry.code);
          }
          value = result;
          break;
        }
        case "scripts": {
          const start = lowerBound(
            catalog.scripts,
            (s) => s.name <= q.afterName,
          );
          value = catalog.scripts.slice(start, start + q.limit);
          break;
        }
        case "sets":
          value = catalog.sets;
          break;
        case "config":
          value =
            q.packageId === "card-library" && !module
              ? libraryConfig
              : pack.config;
          break;
        case "decks":
          value = pack.decks;
          break;
        case "opponents":
          value = pack.opponents;
          break;
        case "limits":
          value = pack.limits;
          break;
        case "story":
          value = pack.stories.find((s) => s.contentId === q.contentId) ?? null;
          break;
        case "asset": {
          const match = /^cards\/(?:full|cropped)\/([1-9][0-9]*)\.jpg$/.exec(
            q.path,
          );
          const owner =
            q.packageId === "card-library" && match
              ? (cardOwners.get(Number(match[1])) ?? q.packageId)
              : q.packageId;
          value = await asset(owner, q.path, signal);
          break;
        }
        case "set-image": {
          const owner = module ?? setOwners.get(q.setId);
          const imageAssetPath = owner
            ? byId.get(owner)?.setImages.get(q.setId)
            : undefined;
          value =
            owner && imageAssetPath
              ? await asset(owner, imageAssetPath, signal)
              : null;
          break;
        }
      }
      return signal.aborted
        ? failure("OPERATION_CANCELLED")
        : { kind: "ok", value: value as QueryMap[Q["kind"]] };
    },
  };
}

/** Built during startup; all gameplay queries reuse resident objects and indexes. */
export function createSnapshotCatalog(
  packs: readonly CriticalSnapshot[],
  assets: ResidentAssetReader,
  executable: ReadonlyMap<string, NonNullable<QueryMap["asset"]>>,
  revision?: (
    packageId: PackageId,
    mapping: MediaMapping,
    signal: AbortSignal,
  ) => Promise<string | null>,
  readMedia?: ConditionalAssetReader,
): ContentQueries {
  return createCatalogQueries(
    prepareCatalogState(packs),
    assets,
    executable,
    revision,
    readMedia,
  );
}
function normalize(value: string): string {
  return isAscii(value)
    ? value.toLowerCase()
    : value.normalize("NFKC").toLocaleLowerCase("en-US");
}
function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}
function lowerBound<T>(
  rows: readonly T[],
  before: (row: T) => boolean,
): number {
  let low = 0,
    high = rows.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (before(rows[mid]!)) low = mid + 1;
    else high = mid;
  }
  return low;
}
function failure<T>(
  code: "OPERATION_CANCELLED" | "RPC_INVALID" | "PACKAGE_NOT_FOUND",
): StorageResult<T> {
  return { kind: "failed", error: { code } };
}
