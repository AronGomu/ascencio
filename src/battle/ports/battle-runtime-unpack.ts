import type { DeckBuilderCardView } from "../../decks/catalog/index.ts";
import type { PinnedDeckRuleset } from "../../decks/validation/index.ts";
import { OCG_TYPE, hasOcgType } from "../../cards/classification/index.ts";
import type { ActiveDuelDependencies } from "../worker/assets/active-duel-dependencies.ts";
import type { EngineCardData } from "../worker/engine/OcgCoreAdapter.ts";
import type { BattleRuntimeInput } from "./battle-runtime-source.ts";

export const PACKED_MAGIC = 0x41534352; // "ASCR"
export const PACKED_VERSION = 1;
export const MODE_MAGIC = 0x4d4f4445; // "MODE"
export const BASE_HEADER_BYTES = 44; // 11 x uint32
export const MODE_HEADER_BYTES = 16; // 4 x uint32
export const CARD_STRIDE_BYTES = 56;
export const TEXT_STRIDE_BYTES = 28;
export const SCRIPT_STRIDE_BYTES = 8;

const MAX_WASM_BYTES = 16 * 1024 * 1024;
const MAX_CARDS = 50_000;
const MAX_SCRIPTS = 50_000;
const MAX_SETCODES = 64;
const MAX_CARD_STRINGS = 128;
const MAX_TEXT_UNITS = 64 * 1024 * 1024;
const MAX_SCRIPT_SOURCE_TOTAL_UNITS = 128 * 1024 * 1024;
const FROZEN_CORE_VERSION = [11, 0] as const;

const DECODER = new TextDecoder();

export interface PackedBattleRuntimeEnvelope {
  readonly schemaVersion: 1;
  readonly snapshotId: string;
  readonly coreVersion: readonly [number, number];
  readonly revisions: Readonly<{
    babelCdb: string;
    cardScripts: string;
  }>;
  readonly wasmBinary: ArrayBuffer;
  readonly packedRuntime: ArrayBuffer;
}

export interface PackedInitializeWireCommand {
  readonly type: "initialize";
  readonly runtime: PackedBattleRuntimeEnvelope;
}

export interface UnpackedBattleRuntimeResources {
  readonly dependencies: ActiveDuelDependencies;
  readonly allowedCardCodes: ReadonlySet<number>;
  readonly deckCatalog: ReadonlyMap<number, DeckBuilderCardView>;
  readonly deckRuleset: PinnedDeckRuleset;
  readonly snapshotId: string;
  readonly coreVersion: readonly [number, number];
  readonly revisions: Readonly<{
    babelCdb: string;
    cardScripts: string;
  }>;
}

export function align4(value: number): number {
  return (value + 3) & ~3;
}

export function align8(value: number): number {
  return (value + 7) & ~7;
}

function invalid(): never {
  throw new Error("BATTLE_RUNTIME_INVALID");
}

export function isPackedBattleRuntimeEnvelope(
  value: unknown,
): value is PackedBattleRuntimeEnvelope {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    "packedRuntime" in value &&
    (value as { packedRuntime?: unknown }).packedRuntime instanceof ArrayBuffer
  );
}

export function parsePackedInitializeWireCommand(
  value: unknown,
): PackedInitializeWireCommand | null {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    return null;
  const record = value as Record<string, unknown>;
  if (record.type !== "initialize") return null;
  if (!isPackedBattleRuntimeEnvelope(record.runtime)) return null;
  if (Object.keys(record).length !== 2) invalid();
  return {
    type: "initialize",
    runtime: validateEnvelopeHeader(record.runtime),
  };
}

function validateEnvelopeHeader(value: unknown): PackedBattleRuntimeEnvelope {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    invalid();
  const env = value as Record<string, unknown>;
  if (
    Object.keys(env).length !== 6 ||
    env.schemaVersion !== 1 ||
    typeof env.snapshotId !== "string" ||
    !/^[a-f0-9]{64}$/.test(env.snapshotId) ||
    !Array.isArray(env.coreVersion) ||
    env.coreVersion.length !== 2 ||
    env.coreVersion[0] !== FROZEN_CORE_VERSION[0] ||
    env.coreVersion[1] !== FROZEN_CORE_VERSION[1] ||
    typeof env.revisions !== "object" ||
    env.revisions === null ||
    Array.isArray(env.revisions)
  ) {
    invalid();
  }
  const rev = env.revisions as Record<string, unknown>;
  if (
    Object.keys(rev).length !== 2 ||
    typeof rev.babelCdb !== "string" ||
    rev.babelCdb.length === 0 ||
    rev.babelCdb.length > 128 ||
    typeof rev.cardScripts !== "string" ||
    rev.cardScripts.length === 0 ||
    rev.cardScripts.length > 128 ||
    !(env.wasmBinary instanceof ArrayBuffer) ||
    env.wasmBinary.byteLength < 1 ||
    env.wasmBinary.byteLength > MAX_WASM_BYTES ||
    !(env.packedRuntime instanceof ArrayBuffer) ||
    env.packedRuntime.byteLength < align8(BASE_HEADER_BYTES) + MODE_HEADER_BYTES
  ) {
    invalid();
  }
  return env as unknown as PackedBattleRuntimeEnvelope;
}

function binarySearch<T extends number | string>(
  arr: ArrayLike<T>,
  target: T,
): number {
  let lo = 0;
  let hi = arr.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const v = arr[mid]!;
    if (v === target) return mid;
    if (v < target) lo = mid + 1;
    else hi = mid - 1;
  }
  return -1;
}

function makeKeyIndex<T extends number | string>(
  items: ArrayLike<T>,
  sorted: boolean,
) {
  if (sorted) {
    return {
      size: items.length,
      has: (key: T) => binarySearch(items, key) !== -1,
      indexOf: (key: T) => binarySearch(items, key),
      *keys(): MapIterator<T> {
        for (let i = 0; i < items.length; i += 1) yield items[i]!;
      },
    };
  }
  const map = new Map<T, number>();
  for (let i = 0; i < items.length; i += 1) {
    const key = items[i]!;
    if (map.has(key)) invalid();
    map.set(key, i);
  }
  return {
    size: map.size,
    has: (key: T) => map.has(key),
    indexOf: (key: T) => map.get(key) ?? -1,
    keys: () => map.keys(),
  };
}

class LazyReadonlyMap<K, V> implements ReadonlyMap<K, V> {
  readonly #size: number;
  readonly #hasKey: (key: K) => boolean;
  readonly #keys: () => MapIterator<K>;
  readonly #load: (key: K) => V | undefined;
  readonly #cache = new Map<K, V>();

  constructor(
    size: number,
    hasKey: (key: K) => boolean,
    keys: () => MapIterator<K>,
    load: (key: K) => V | undefined,
  ) {
    this.#size = size;
    this.#hasKey = hasKey;
    this.#keys = keys;
    this.#load = load;
  }

  get size(): number {
    return this.#size;
  }

  has(key: K): boolean {
    return this.#hasKey(key);
  }

  get(key: K): V | undefined {
    const cached = this.#cache.get(key);
    if (cached !== undefined) return cached;
    const loaded = this.#load(key);
    if (loaded !== undefined) this.#cache.set(key, loaded);
    return loaded;
  }

  keys(): MapIterator<K> {
    return this.#keys();
  }

  *values(): MapIterator<V> {
    for (const key of this.#keys()) yield this.get(key)!;
  }

  *entries(): MapIterator<[K, V]> {
    for (const key of this.#keys()) yield [key, this.get(key)!];
  }

  [Symbol.iterator](): MapIterator<[K, V]> {
    return this.entries();
  }

  forEach(
    callbackfn: (value: V, key: K, map: ReadonlyMap<K, V>) => void,
    thisArg?: unknown,
  ): void {
    for (const key of this.#keys()) {
      callbackfn.call(thisArg, this.get(key)!, key, this);
    }
  }
}

export function createLazyDeckCatalog(
  cards: ReadonlyMap<number, { readonly type: number }>,
  texts: ReadonlyMap<
    number,
    { readonly name: string; readonly description: string }
  >,
): ReadonlyMap<number, DeckBuilderCardView> {
  return new LazyReadonlyMap(
    cards.size,
    (code) => cards.has(code),
    () => cards.keys(),
    (code) => {
      const card = cards.get(code);
      if (card === undefined) return undefined;
      const text = texts.get(code);
      if (text === undefined) return undefined;
      const extra =
        hasOcgType(card.type, OCG_TYPE.FUSION) ||
        hasOcgType(card.type, OCG_TYPE.SYNCHRO) ||
        hasOcgType(card.type, OCG_TYPE.XYZ) ||
        hasOcgType(card.type, OCG_TYPE.LINK);
      return {
        code,
        name: text.name,
        description: text.description,
        family: hasOcgType(card.type, OCG_TYPE.SPELL)
          ? "spell"
          : hasOcgType(card.type, OCG_TYPE.TRAP)
            ? "trap"
            : "monster",
        subtypes: [],
        attribute: null,
        race: null,
        levelRankLink: null,
        ratingLabel: null,
        attack: null,
        defense: null,
        pendulumScales: null,
        linkMarkers: [],
        canonicalZone: extra ? "extra" : "main",
        imageUrl: null,
        scope: 3,
        rawType: card.type,
      };
    },
  );
}

type ActiveCardText =
  ActiveDuelDependencies["texts"] extends ReadonlyMap<number, infer T>
    ? T
    : never;

/**
 * Validates and unpacks a transferred `PackedBattleRuntimeEnvelope` into lazy,
 * zero-bloat `ReadonlyMap` views directly backed by the transferred `ArrayBuffer`.
 */
export function unpackPackedBattleRuntimeResources(
  rawEnvelope: unknown,
): UnpackedBattleRuntimeResources {
  const envelope = validateEnvelopeHeader(rawEnvelope);
  const bytes = new Uint8Array(envelope.packedRuntime);
  const view = new DataView(envelope.packedRuntime);
  const totalLen = bytes.byteLength;

  if (
    view.getUint32(0, true) !== PACKED_MAGIC ||
    view.getUint32(4, true) !== PACKED_VERSION
  )
    invalid();
  const cardCount = view.getUint32(8, true);
  const totalSetcodes = view.getUint32(12, true);
  const textCount = view.getUint32(16, true);
  const totalTextStrings = view.getUint32(20, true);
  const scriptCount = view.getUint32(24, true);
  const globalsCount = view.getUint32(28, true);
  const scriptNamesByteLen = view.getUint32(32, true);
  const stringsJsonByteLen = view.getUint32(36, true);
  const utf8BlobByteLen = view.getUint32(40, true);

  if (
    cardCount > MAX_CARDS ||
    textCount > MAX_CARDS ||
    scriptCount > MAX_SCRIPTS ||
    globalsCount > MAX_SCRIPTS ||
    totalSetcodes > cardCount * MAX_SETCODES ||
    totalTextStrings > textCount * MAX_CARD_STRINGS ||
    stringsJsonByteLen > MAX_TEXT_UNITS ||
    utf8BlobByteLen > MAX_SCRIPT_SOURCE_TOTAL_UNITS + MAX_TEXT_UNITS
  )
    invalid();

  const cardsOffset = align8(BASE_HEADER_BYTES);
  const setcodesOffset = cardsOffset + cardCount * CARD_STRIDE_BYTES;
  const textsOffset = setcodesOffset + totalSetcodes * 4;
  const textStringsOffset = textsOffset + textCount * TEXT_STRIDE_BYTES;
  const scriptsOffset = textStringsOffset + totalTextStrings * 8;
  const scriptNamesOffset = scriptsOffset + scriptCount * SCRIPT_STRIDE_BYTES;
  const stringsJsonOffset = scriptNamesOffset + align4(scriptNamesByteLen);
  const utf8OffsetInPack = stringsJsonOffset + align4(stringsJsonByteLen);
  const modeOffset = align4(utf8OffsetInPack + utf8BlobByteLen);

  if (
    modeOffset + MODE_HEADER_BYTES > totalLen ||
    view.getUint32(modeOffset, true) !== MODE_MAGIC
  )
    invalid();
  const allowedCount = view.getUint32(modeOffset + 4, true);
  const limitCount = view.getUint32(modeOffset + 8, true);
  const metaJsonByteLen = view.getUint32(modeOffset + 12, true);
  if (
    allowedCount > MAX_CARDS ||
    limitCount > MAX_CARDS ||
    metaJsonByteLen === 0 ||
    metaJsonByteLen > 4096
  )
    invalid();

  const allowedOffset = modeOffset + MODE_HEADER_BYTES;
  const limitCodesOffset = allowedOffset + allowedCount * 4;
  const limitValuesOffset = limitCodesOffset + limitCount * 4;
  const metaOffset = limitValuesOffset + align4(limitCount);
  if (metaOffset + metaJsonByteLen > totalLen) invalid();

  const cardCodes = new Uint32Array(cardCount);
  let cardsSorted = true;
  let prevCardCode = 0;
  for (let i = 0; i < cardCount; i += 1) {
    const base = cardsOffset + i * CARD_STRIDE_BYTES;
    const code = view.getUint32(base + 8, true);
    const scStart = view.getUint32(base + 48, true);
    const scLen = view.getUint32(base + 52, true);
    if (code === 0 || scLen > MAX_SETCODES || scStart + scLen > totalSetcodes)
      invalid();
    if (code <= prevCardCode) cardsSorted = false;
    prevCardCode = code;
    cardCodes[i] = code;
  }
  const cardIndex = makeKeyIndex(cardCodes, cardsSorted);
  for (let i = 0; i < cardCount; i += 1) {
    const alias = view.getUint32(
      cardsOffset + i * CARD_STRIDE_BYTES + 12,
      true,
    );
    if (alias !== 0 && !cardIndex.has(alias)) invalid();
  }

  const textCodes = new Uint32Array(textCount);
  let textsSorted = true;
  let prevTextCode = 0;
  for (let i = 0; i < textCount; i += 1) {
    const base = textsOffset + i * TEXT_STRIDE_BYTES;
    const code = view.getUint32(base, true);
    const nameOff = view.getUint32(base + 4, true);
    const nameLen = view.getUint32(base + 8, true);
    const descOff = view.getUint32(base + 12, true);
    const descLen = view.getUint32(base + 16, true);
    const strStart = view.getUint32(base + 20, true);
    const strLen = view.getUint32(base + 24, true);
    if (
      code === 0 ||
      nameOff + nameLen > utf8BlobByteLen ||
      descOff + descLen > utf8BlobByteLen ||
      strLen > MAX_CARD_STRINGS ||
      strStart + strLen > totalTextStrings
    )
      invalid();
    if (code <= prevTextCode) textsSorted = false;
    prevTextCode = code;
    textCodes[i] = code;
  }
  const textIndex = makeKeyIndex(textCodes, textsSorted);
  if (cardsSorted && textsSorted && cardCount === textCount) {
    for (let i = 0; i < cardCount; i += 1) {
      if (cardCodes[i] !== textCodes[i]) invalid();
    }
  } else {
    for (let i = 0; i < cardCount; i += 1) {
      if (!textIndex.has(cardCodes[i]!)) invalid();
    }
  }
  for (let i = 0; i < totalTextStrings; i += 1) {
    const sBase = textStringsOffset + i * 8;
    if (
      view.getUint32(sBase, true) + view.getUint32(sBase + 4, true) >
      utf8BlobByteLen
    )
      invalid();
  }

  let scriptNamesList: string[] = [];
  let scriptsSorted = true;
  if (scriptCount > 0) {
    scriptNamesList = DECODER.decode(
      bytes.subarray(scriptNamesOffset, scriptNamesOffset + scriptNamesByteLen),
    ).split("\n");
    if (scriptNamesList.length !== scriptCount) invalid();
    let prevName = "";
    for (let i = 0; i < scriptCount; i += 1) {
      const name = scriptNamesList[i]!;
      const base = scriptsOffset + i * SCRIPT_STRIDE_BYTES;
      if (
        name.length === 0 ||
        view.getUint32(base, true) + view.getUint32(base + 4, true) >
          utf8BlobByteLen
      )
        invalid();
      if (i > 0 && name <= prevName) scriptsSorted = false;
      prevName = name;
    }
  }
  const scriptIndex = makeKeyIndex(scriptNamesList, scriptsSorted);

  const parsedStrings = JSON.parse(
    DECODER.decode(
      bytes.subarray(stringsJsonOffset, stringsJsonOffset + stringsJsonByteLen),
    ),
  ) as BattleRuntimeInput["strings"];
  if (
    typeof parsedStrings !== "object" ||
    parsedStrings === null ||
    typeof parsedStrings.system !== "object" ||
    parsedStrings.system === null ||
    typeof parsedStrings.victory !== "object" ||
    parsedStrings.victory === null ||
    Object.keys(parsedStrings.system).length === 0 ||
    Object.keys(parsedStrings.victory).length === 0
  )
    invalid();

  const allowedCardCodes = new Set<number>();
  let allowedSorted = true;
  let prevAllowed = 0;
  let cardCursor = 0;
  for (let i = 0; i < allowedCount; i += 1) {
    const code = view.getUint32(allowedOffset + i * 4, true);
    if (code <= prevAllowed) allowedSorted = false;
    prevAllowed = code;
    if (cardsSorted && allowedSorted) {
      while (cardCursor < cardCount && cardCodes[cardCursor]! < code)
        cardCursor += 1;
      if (cardCursor >= cardCount || cardCodes[cardCursor] !== code) invalid();
    } else if (!cardIndex.has(code)) invalid();
    allowedCardCodes.add(code);
  }

  const rulesetMeta = JSON.parse(
    DECODER.decode(bytes.subarray(metaOffset, metaOffset + metaJsonByteLen)),
  ) as { id?: unknown; revision?: unknown };
  if (
    typeof rulesetMeta.id !== "string" ||
    rulesetMeta.id.length === 0 ||
    typeof rulesetMeta.revision !== "string" ||
    rulesetMeta.revision.length === 0
  )
    invalid();

  const quantityByCode = new Map<number, 0 | 1 | 2 | 3>();
  let limitCardCursor = 0;
  let prevLimitCode = 0;
  let limitsSorted = true;
  for (let i = 0; i < limitCount; i += 1) {
    const code = view.getUint32(limitCodesOffset + i * 4, true);
    const qty = bytes[limitValuesOffset + i]!;
    if (qty > 3) invalid();
    if (code <= prevLimitCode) limitsSorted = false;
    prevLimitCode = code;
    if (cardsSorted && limitsSorted) {
      while (limitCardCursor < cardCount && cardCodes[limitCardCursor]! < code)
        limitCardCursor += 1;
      if (limitCardCursor >= cardCount || cardCodes[limitCardCursor] !== code)
        invalid();
    } else if (!cardIndex.has(code)) invalid();
    quantityByCode.set(code, qty as 0 | 1 | 2 | 3);
  }

  const utf8Blob = bytes.subarray(
    utf8OffsetInPack,
    utf8OffsetInPack + utf8BlobByteLen,
  );
  const decodeSlice = (off: number, len: number): string =>
    len === 0 ? "" : DECODER.decode(utf8Blob.subarray(off, off + len));

  const cards = new LazyReadonlyMap<number, EngineCardData>(
    cardIndex.size,
    cardIndex.has,
    cardIndex.keys,
    (code) => {
      const index = cardIndex.indexOf(code);
      if (index === -1) return undefined;
      const base = cardsOffset + index * CARD_STRIDE_BYTES;
      const scStart = view.getUint32(base + 48, true);
      const scLen = view.getUint32(base + 52, true);
      const setcodes: number[] = new Array<number>(scLen);
      for (let i = 0; i < scLen; i += 1) {
        setcodes[i] = view.getUint32(setcodesOffset + (scStart + i) * 4, true);
      }
      return Object.freeze({
        code,
        alias: view.getUint32(base + 12, true),
        setcodes,
        type: view.getUint32(base + 16, true),
        level: view.getUint32(base + 20, true),
        attribute: view.getUint32(base + 24, true),
        race: view.getBigUint64(base, true),
        attack: view.getInt32(base + 28, true),
        defense: view.getInt32(base + 32, true),
        lscale: view.getUint32(base + 36, true),
        rscale: view.getUint32(base + 40, true),
        link_marker: view.getUint32(base + 44, true),
      });
    },
  );

  const texts = new LazyReadonlyMap<number, ActiveCardText>(
    textIndex.size,
    textIndex.has,
    textIndex.keys,
    (code) => {
      const index = textIndex.indexOf(code);
      if (index === -1) return undefined;
      const base = textsOffset + index * TEXT_STRIDE_BYTES;
      const strStart = view.getUint32(base + 20, true);
      const strLen = view.getUint32(base + 24, true);
      const strings: string[] = new Array<string>(strLen);
      for (let i = 0; i < strLen; i += 1) {
        const sBase = textStringsOffset + (strStart + i) * 8;
        strings[i] = decodeSlice(
          view.getUint32(sBase, true),
          view.getUint32(sBase + 4, true),
        );
      }
      return Object.freeze({
        code,
        name: decodeSlice(
          view.getUint32(base + 4, true),
          view.getUint32(base + 8, true),
        ),
        description: decodeSlice(
          view.getUint32(base + 12, true),
          view.getUint32(base + 16, true),
        ),
        strings: Object.freeze(strings),
      }) as ActiveCardText;
    },
  );

  const scripts = new LazyReadonlyMap<string, string>(
    scriptIndex.size,
    scriptIndex.has,
    scriptIndex.keys,
    (name) => {
      const index = scriptIndex.indexOf(name);
      if (index === -1) return undefined;
      const base = scriptsOffset + index * SCRIPT_STRIDE_BYTES;
      return decodeSlice(
        view.getUint32(base, true),
        view.getUint32(base + 4, true),
      );
    },
  );

  const dependencies: ActiveDuelDependencies = Object.freeze({
    cards,
    texts,
    scripts,
    strings: parsedStrings,
    images: new Map(),
    counts: Object.freeze({
      cards: cards.size,
      texts: texts.size,
      scripts: scripts.size,
      globals: globalsCount,
      images: 0,
    }),
  });

  return {
    dependencies,
    allowedCardCodes,
    deckCatalog: createLazyDeckCatalog(cards, texts),
    deckRuleset: Object.freeze({
      id: rulesetMeta.id,
      revision: rulesetMeta.revision,
      quantityByCode,
    }),
    snapshotId: envelope.snapshotId,
    coreVersion: envelope.coreVersion,
    revisions: envelope.revisions,
  };
}
