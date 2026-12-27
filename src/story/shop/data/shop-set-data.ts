import {
  progressSatisfied,
  type CampaignProgress,
  type CommerceContent,
  type EconomyPolicy,
  type BoosterProduct,
  type ProgressRequirement,
} from "../../../modules/index.ts";
import type { StorySet } from "../../ports/story-release.ts";
import type { ShopRarity } from "../../model/story-state.ts";
/* The one declaration of how the tiers rank. It lives beside the collection's
   grouping because that is what reads it most, but the ordering is the shop's
   own and there is exactly one of it — a second table here is how "rarest
   wins" comes out differently on two screens. */
import { RARITY_ORDER } from "../../collection/group-by-rarity.ts";
import type { ShopCardOffer } from "./shop-rarity.ts";
import { inferRarity } from "./shop-rarity.ts";
import type { DeckBuilderCardView } from "../../../decks/catalog/index.ts";
import { installedShopCards } from "./installed-shop-cards.ts";
import { expectedPackResale } from "./pack-generator.ts";
import { MAX_PACK_RESALE_DP, SELL_PRICE_DP } from "./shop-pricing.ts";

export interface ShopSetCard {
  readonly code: number;
  readonly name: string;
  readonly rarity: ShopRarity;
}

export interface ShopSetEntry {
  readonly sourceSetId?: string;
  readonly priceDp?: number;
  readonly booster?: BoosterProduct;
  readonly requiresProgress?: readonly ProgressRequirement[];
  readonly imageUrl?: string | null;
  readonly id: string;
  readonly name: string;
  readonly releaseYear: number;
  readonly released: boolean;
  readonly cards: readonly ShopSetCard[];
}

export interface ShopSetData {
  readonly economy?: EconomyPolicy;
  readonly singles?: boolean;
  readonly valuationSets?: readonly ShopSetEntry[];
  readonly products?: readonly BoosterProduct[];
  readonly version: 1;
  readonly sets: readonly ShopSetEntry[];
}

const RARITY_RANK: Readonly<Record<ShopRarity, number>> = Object.freeze(
  Object.fromEntries(
    RARITY_ORDER.map((rarity, index) => [rarity, index]),
  ) as Record<ShopRarity, number>,
);

const EMPTY_OFFERS: readonly ShopCardOffer[] = Object.freeze([]);

export function installedShopSetData(
  sets: readonly StorySet[],
  commerce?: CommerceContent,
  shopId?: string,
): ShopSetData {
  const uniqueSets = new Map<string, StorySet>();
  for (let i = 0; i < sets.length; i++) {
    const set = sets[i]!;
    uniqueSets.set(set.id, set);
  }
  const baseEntries: ShopSetEntry[] = [];
  const baseSetById = new Map<string, ShopSetEntry>();
  for (const set of uniqueSets.values()) {
    const entry: ShopSetEntry = Object.freeze({
      id: set.id,
      name: set.name,
      releaseYear: set.releaseYear,
      released: true,
      cards: installedShopCards(set),
    });
    baseEntries.push(entry);
    baseSetById.set(entry.id, entry);
  }
  const frozenBaseSets = Object.freeze(baseEntries);
  const data: ShopSetData = Object.freeze({
    version: 1 as const,
    sets: frozenBaseSets,
  });
  const shop = commerce?.shops.find((candidate) => candidate.id === shopId);
  if (commerce !== undefined && shop === undefined)
    throw new Error("STORY_SHOP_INVALID");
  const economy = commerce?.economies.find(
    (candidate) => candidate.id === shop?.economyId,
  );
  let configured: readonly ShopSetEntry[];
  if (shop === undefined) {
    configured = frozenBaseSets;
  } else {
    const boosterById = new Map<string, BoosterProduct>();
    for (let i = 0; i < commerce!.boosters.length; i++) {
      const product = commerce!.boosters[i]!;
      boosterById.set(product.id, product);
    }
    configured = shop.offers.map((offer) => {
      const booster = boosterById.get(offer.boosterId)!;
      const set = baseSetById.get(booster.setId);
      if (!set) throw new Error("STORY_SHOP_SET_MISSING");
      return {
        ...set,
        id: booster.id,
        name: booster.name,
        sourceSetId: set.id,
        priceDp: offer.priceDp,
        released: offer.enabled,
        booster,
        requiresProgress: offer.requiresProgress,
      };
    });
  }
  const valuation: ShopSetData = { ...data, valuationSets: frozenBaseSets };
  const rarities = rarityIndex(valuation);
  const sellPrices = economy?.sellPrices ?? SELL_PRICE_DP;
  const maxPackResale = economy?.maxPackResale ?? MAX_PACK_RESALE_DP;
  const sellPriceFor = ({ code }: ShopCardOffer): number =>
    sellPrices[rarities.get(code) ?? "common"];
  const result: ShopSetData = Object.freeze({
    ...valuation,
    ...(economy === undefined
      ? {}
      : { economy, singles: shop!.singles, products: commerce!.boosters }),
    sets: Object.freeze(
      configured.map((set) =>
        Object.freeze({
          ...set,
          released:
            set.released &&
            set.cards.length > 0 &&
            expectedPackResale(set.cards, sellPriceFor, set.booster) <=
              maxPackResale,
        }),
      ),
    ),
  });
  rarityIndexByData.set(result, rarities);
  return result;
}

const SHOP_RARITIES = new Set<string>([
  "common",
  "rare",
  "super-rare",
  "ultra-rare",
  "secret-rare",
  "ultimate-rare",
  "ghost-rare",
]);

function isShopRarity(v: unknown): v is ShopRarity {
  return typeof v === "string" && SHOP_RARITIES.has(v);
}

function isShopSetCard(v: unknown): v is ShopSetCard {
  if (typeof v !== "object" || v === null) return false;
  const c = v as Record<string, unknown>;
  return (
    typeof c.code === "number" &&
    Number.isInteger(c.code) &&
    c.code >= 0 &&
    typeof c.name === "string" &&
    isShopRarity(c.rarity)
  );
}

function isShopSetEntry(v: unknown): v is ShopSetEntry {
  if (typeof v !== "object" || v === null) return false;
  const e = v as Record<string, unknown>;
  return (
    typeof e.id === "string" &&
    e.id.length > 0 &&
    typeof e.name === "string" &&
    typeof e.releaseYear === "number" &&
    Number.isInteger(e.releaseYear) &&
    typeof e.released === "boolean" &&
    Array.isArray(e.cards) &&
    e.cards.every(isShopSetCard)
  );
}

export function parseShopSetData(raw: unknown): ShopSetData | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw))
    return null;
  const d = raw as Record<string, unknown>;
  if (d.version !== 1) return null;
  if (!Array.isArray(d.sets)) return null;
  const seen = new Set<string>();
  for (const entry of d.sets) {
    if (!isShopSetEntry(entry)) return null;
    const { id } = entry as ShopSetEntry;
    if (seen.has(id)) return null;
    seen.add(id);
  }
  return { version: 1, sets: d.sets as readonly ShopSetEntry[] };
}

interface ShopDataIndex {
  readonly setById: ReadonlyMap<string, ShopSetEntry>;
  readonly valuationSetById: ReadonlyMap<string, ShopSetEntry>;
  readonly productById: ReadonlyMap<string, BoosterProduct>;
  readonly offersById: Map<string, readonly ShopCardOffer[]>;
  readonly offerKeysById: Map<string, ReadonlySet<string>>;
  nameByCode: ReadonlyMap<number, string> | null;
}

const shopDataIndexByData = new WeakMap<ShopSetData, ShopDataIndex>();

function shopDataIndex(data: ShopSetData): ShopDataIndex {
  const cached = shopDataIndexByData.get(data);
  if (cached !== undefined) return cached;

  const setById = new Map<string, ShopSetEntry>();
  for (let i = 0; i < data.sets.length; i++) {
    const entry = data.sets[i]!;
    if (!setById.has(entry.id)) setById.set(entry.id, entry);
  }
  const valuationSetById = new Map<string, ShopSetEntry>();
  if (data.valuationSets !== undefined) {
    for (let i = 0; i < data.valuationSets.length; i++) {
      const entry = data.valuationSets[i]!;
      if (!valuationSetById.has(entry.id))
        valuationSetById.set(entry.id, entry);
    }
  }
  const productById = new Map<string, BoosterProduct>();
  if (data.products !== undefined) {
    for (let i = 0; i < data.products.length; i++) {
      const product = data.products[i]!;
      if (!productById.has(product.id)) productById.set(product.id, product);
    }
  }
  const indexed: ShopDataIndex = {
    setById,
    valuationSetById,
    productById,
    offersById: new Map(),
    offerKeysById: new Map(),
    nameByCode: null,
  };
  shopDataIndexByData.set(data, indexed);
  return indexed;
}

const EMPTY_NAME_BY_CODE: ReadonlyMap<number, string> = new Map();

export function shopNameByCode(
  data: ShopSetData | null,
): ReadonlyMap<number, string> {
  if (data === null) return EMPTY_NAME_BY_CODE;
  const index = shopDataIndex(data);
  if (index.nameByCode !== null) return index.nameByCode;
  const map = new Map<number, string>();
  for (let i = 0; i < data.sets.length; i++) {
    const cards = data.sets[i]!.cards;
    for (let j = 0; j < cards.length; j++) {
      const card = cards[j]!;
      map.set(card.code, card.name);
    }
  }
  index.nameByCode = map;
  return map;
}

export function shopSetById(
  data: ShopSetData | null,
  setId: string | null,
): ShopSetEntry | undefined {
  if (data === null || setId === null) return undefined;
  return shopDataIndex(data).setById.get(setId);
}

export function shopProductById(
  data: ShopSetData | null,
  productId: string,
): BoosterProduct | undefined {
  if (data === null) return undefined;
  return shopDataIndex(data).productById.get(productId);
}

export function contentsOf(
  data: ShopSetData,
  setId: string,
): readonly ShopCardOffer[] {
  const index = shopDataIndex(data);
  const cached = index.offersById.get(setId);
  if (cached !== undefined) return cached;
  const product = index.productById.get(setId);
  const entry =
    index.setById.get(setId) ??
    (product === undefined
      ? undefined
      : index.valuationSetById.get(product.setId));
  const offers =
    entry === undefined
      ? EMPTY_OFFERS
      : Object.freeze(
          entry.cards.map((c) => ({ code: c.code, rarity: c.rarity })),
        );
  index.offersById.set(setId, offers);
  return offers;
}

export function hasShopOffer(
  data: ShopSetData,
  setId: string,
  code: number,
  rarity: ShopRarity,
): boolean {
  const index = shopDataIndex(data);
  let keys = index.offerKeysById.get(setId);
  if (keys === undefined) {
    const offers = contentsOf(data, setId);
    const set = new Set<string>();
    for (let i = 0; i < offers.length; i++) {
      const offer = offers[i]!;
      set.add(`${offer.code}:${offer.rarity}`);
    }
    keys = set;
    index.offerKeysById.set(setId, keys);
  }
  return keys.has(`${code}:${rarity}`);
}

/* The shelf's answer to "may this be bought?", resolved where the set list
   actually lives. `reduceStory` is pure and synchronous and never sees this
   document, so it takes the answer on the command — the same way
   `open-boosters` takes cards it could not have generated itself. An id the
   data does not name is not released: a pack this build cannot list is a pack
   it cannot sell. */
export function isSetReleased(
  data: ShopSetData | null,
  setId: string,
  progress: CampaignProgress = {
    schemaVersion: 1,
    completedChapterIds: [],
    facts: {},
  },
): boolean {
  if (data === null) return false;
  const set = shopDataIndex(data).setById.get(setId);
  if (set?.released !== true) return false;
  const requirements = set.requiresProgress;
  return (
    requirements === undefined ||
    requirements.length === 0 ||
    progressSatisfied(progress, requirements)
  );
}

const rarityIndexByData = new WeakMap<
  ShopSetData,
  ReadonlyMap<number, ShopRarity>
>();

function rarityIndex(data: ShopSetData): ReadonlyMap<number, ShopRarity> {
  const cached = rarityIndexByData.get(data);
  if (cached !== undefined) return cached;

  const indexed = new Map<number, ShopRarity>();
  const sourceSets = data.valuationSets ?? data.sets;
  for (let s = 0; s < sourceSets.length; s++) {
    const cards = sourceSets[s]!.cards;
    for (let c = 0; c < cards.length; c++) {
      const card = cards[c]!;
      const best = indexed.get(card.code);
      if (best === undefined || RARITY_RANK[card.rarity] > RARITY_RANK[best]) {
        indexed.set(card.code, card.rarity);
      }
    }
  }
  rarityIndexByData.set(data, indexed);
  return indexed;
}

export function resolveCardRarity(
  code: number,
  data: ShopSetData | null,
  view: DeckBuilderCardView | undefined,
): ShopRarity {
  if (data !== null) {
    const rarity = rarityIndex(data).get(code);
    if (rarity !== undefined) return rarity;
  }
  if (view !== undefined) return inferRarity(view);
  return "common";
}
