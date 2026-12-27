import { validRequirements } from "../progress.ts";
import {
  COMMERCE_RARITIES,
  type CommerceContent,
  type CanonicalSet,
} from "./content.ts";

const REFERENCE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const SET_IMAGE_PATH_PATTERN = /^sets\/[A-Za-z0-9_-]+\.(jpg|png|webp|svg)$/;
const CANONICAL_SET_KEYS = [
  "id",
  "name",
  "releaseYear",
  "imageAssetPath",
  "cards",
] as const;
const CANONICAL_CARD_KEYS = [
  "cardCode",
  "printingCode",
  "rarity",
  "sourceRarity",
  "sourceRarityCode",
] as const;
const COMMERCE_KEYS = [
  "schemaVersion",
  "economies",
  "boosters",
  "shops",
] as const;
const ECONOMY_KEYS = [
  "id",
  "sellPrices",
  "singlesMultiplier",
  "maxPackResale",
] as const;
const BOOSTER_KEYS = ["id", "name", "setId", "replacement", "slots"] as const;
const SLOT_KEYS = ["count", "rarities", "fallback"] as const;
const WEIGHTED_RARITY_KEYS = ["rarity", "weight"] as const;
const SHOP_KEYS = ["id", "economyId", "offers", "singles"] as const;
const OFFER_KEYS = [
  "boosterId",
  "priceDp",
  "enabled",
  "requiresProgress",
] as const;
const COMMERCE_RARITY_BIT = new Map<unknown, number>(
  COMMERCE_RARITIES.map((rarity, index) => [rarity, 1 << index]),
);

export function exact(
  value: unknown,
  keys: readonly string[],
): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    return false;
  const own = Object.keys(value);
  const len = keys.length;
  if (own.length !== len) return false;
  let inOrder = true;
  for (let i = 0; i < len; i++) {
    if (own[i] !== keys[i]) {
      inOrder = false;
      break;
    }
  }
  if (inOrder) return true;
  if (len <= 8) {
    for (let i = 0; i < len; i++) {
      if (!keys.includes(own[i]!)) return false;
    }
    return true;
  }
  const keySet = new Set(keys);
  for (let i = 0; i < len; i++) {
    if (!keySet.has(own[i]!)) return false;
  }
  return true;
}
export function reference(value: unknown): value is string {
  return typeof value === "string" && REFERENCE_PATTERN.test(value);
}
function text(value: unknown, empty = false): value is string {
  if (typeof value !== "string") return false;
  const len = value.length;
  if (len > 512) return false;
  if (!empty) {
    if (len === 0) return false;
    const first = value.charCodeAt(0);
    if ((first <= 32 || first >= 127) && value.trim().length === 0)
      return false;
  }
  for (let i = 0; i < len; i++) {
    if (value.charCodeAt(i) < 32) return false;
  }
  return true;
}
export function integer(
  value: unknown,
  min = 0,
  max = 1_000_000_000,
): value is number {
  return (
    typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value >= min &&
    value <= max
  );
}
function list(value: unknown, max = 10000): value is unknown[] {
  if (!Array.isArray(value) || value.length > max) return false;
  for (let i = 0; i < value.length; i++) {
    if (!(i in value)) return false;
  }
  return true;
}
function uniqueIds(items: readonly { readonly id: string }[]): boolean {
  const seen = new Set<string>();
  for (let i = 0; i < items.length; i++) {
    const id = items[i]!.id;
    if (seen.has(id)) return false;
    seen.add(id);
  }
  return true;
}
export function validCanonicalSet(value: unknown): value is CanonicalSet {
  if (
    !exact(value, CANONICAL_SET_KEYS) ||
    !reference(value.id) ||
    !text(value.name) ||
    !(value.releaseYear === null || integer(value.releaseYear, 1, 9999)) ||
    !(
      value.imageAssetPath === null ||
      (typeof value.imageAssetPath === "string" &&
        SET_IMAGE_PATH_PATTERN.test(value.imageAssetPath))
    ) ||
    !list(value.cards, 100000)
  )
    return false;
  const cards = value.cards;
  const seen = new Set<string>();
  for (let i = 0; i < cards.length; i++) {
    const card = cards[i];
    if (
      !exact(card, CANONICAL_CARD_KEYS) ||
      !integer(card.cardCode, 1, 4294967295) ||
      !text(card.printingCode) ||
      !COMMERCE_RARITY_BIT.has(card.rarity) ||
      !text(card.sourceRarity) ||
      !text(card.sourceRarityCode, true)
    )
      return false;
    // `text()` rejects all code units < 32, so `\0` cannot occur in any field.
    const key = `${card.cardCode}\0${card.printingCode}\0${card.sourceRarity}\0${card.sourceRarityCode}`;
    if (seen.has(key)) return false;
    seen.add(key);
  }
  return true;
}
/** Shape validation allows references supplied by another declared package. */
export function validateCommerce(
  value: unknown,
  setIds?: ReadonlySet<string>,
  references = true,
): value is CommerceContent {
  if (
    !exact(value, COMMERCE_KEYS) ||
    value.schemaVersion !== 1 ||
    !list(value.economies) ||
    !list(value.boosters) ||
    !list(value.shops)
  )
    return false;
  const economyIds = new Set<string>();
  for (let i = 0; i < value.economies.length; i++) {
    const economy = value.economies[i];
    if (
      !exact(economy, ECONOMY_KEYS) ||
      !reference(economy.id) ||
      !exact(economy.sellPrices, COMMERCE_RARITIES) ||
      !integer(economy.singlesMultiplier, 1, 1000) ||
      !integer(economy.maxPackResale)
    )
      return false;
    const sellPrices = economy.sellPrices;
    for (let r = 0; r < COMMERCE_RARITIES.length; r++) {
      if (!integer(sellPrices[COMMERCE_RARITIES[r]!])) return false;
    }
    if (economyIds.has(economy.id)) return false;
    economyIds.add(economy.id);
  }
  const boosterIds = new Set<string>();
  for (let i = 0; i < value.boosters.length; i++) {
    const booster = value.boosters[i];
    if (
      !exact(booster, BOOSTER_KEYS) ||
      !reference(booster.id) ||
      !text(booster.name) ||
      !reference(booster.setId) ||
      booster.replacement !== "with" ||
      !list(booster.slots, 100) ||
      !booster.slots.length ||
      (setIds !== undefined && !setIds.has(booster.setId))
    )
      return false;
    let count = 0;
    for (let s = 0; s < booster.slots.length; s++) {
      const slot = booster.slots[s];
      if (
        !exact(slot, SLOT_KEYS) ||
        !integer(slot.count, 1, 100) ||
        slot.fallback !== "all" ||
        !list(slot.rarities, 7) ||
        !slot.rarities.length
      )
        return false;
      let rarityMask = 0;
      for (let r = 0; r < slot.rarities.length; r++) {
        const weighted = slot.rarities[r];
        if (!exact(weighted, WEIGHTED_RARITY_KEYS)) return false;
        const bit = COMMERCE_RARITY_BIT.get(weighted.rarity);
        if (
          bit === undefined ||
          (rarityMask & bit) !== 0 ||
          !integer(weighted.weight, 1, 1000000)
        )
          return false;
        rarityMask |= bit;
      }
      count += slot.count;
    }
    if (count > 100) return false;
    if (boosterIds.has(booster.id)) return false;
    boosterIds.add(booster.id);
  }
  const shopIds = new Set<string>();
  for (let i = 0; i < value.shops.length; i++) {
    const shop = value.shops[i];
    if (
      !exact(shop, SHOP_KEYS) ||
      !reference(shop.id) ||
      !reference(shop.economyId) ||
      typeof shop.singles !== "boolean" ||
      !list(shop.offers)
    )
      return false;
    const offerBoosterIds = new Set<string>();
    for (let o = 0; o < shop.offers.length; o++) {
      const offer = shop.offers[o];
      if (
        !exact(offer, OFFER_KEYS) ||
        !reference(offer.boosterId) ||
        !integer(offer.priceDp) ||
        typeof offer.enabled !== "boolean" ||
        !validRequirements(offer.requiresProgress)
      )
        return false;
      if (offerBoosterIds.has(offer.boosterId)) return false;
      offerBoosterIds.add(offer.boosterId);
    }
    if (shopIds.has(shop.id)) return false;
    shopIds.add(shop.id);
  }
  if (!references) return true;
  const content = value as unknown as CommerceContent;
  for (let i = 0; i < content.shops.length; i++) {
    const shop = content.shops[i]!;
    if (!economyIds.has(shop.economyId)) return false;
    for (let o = 0; o < shop.offers.length; o++) {
      if (!boosterIds.has(shop.offers[o]!.boosterId)) return false;
    }
  }
  return true;
}
export function mergeCommerce(
  values: readonly CommerceContent[],
): CommerceContent {
  const economies: CommerceContent["economies"][number][] = [];
  const boosters: CommerceContent["boosters"][number][] = [];
  const shops: CommerceContent["shops"][number][] = [];
  for (let i = 0; i < values.length; i++) {
    const v = values[i]!;
    for (let j = 0; j < v.economies.length; j++)
      economies.push(v.economies[j]!);
    for (let j = 0; j < v.boosters.length; j++) boosters.push(v.boosters[j]!);
    for (let j = 0; j < v.shops.length; j++) shops.push(v.shops[j]!);
  }
  const result: CommerceContent = {
    schemaVersion: 1,
    economies,
    boosters,
    shops,
  };
  if (
    !uniqueIds(result.economies) ||
    !uniqueIds(result.boosters) ||
    !uniqueIds(result.shops)
  )
    throw new Error("COMMERCE_IDENTITY_CONFLICT");
  if (!validateCommerce(result)) throw new Error("COMMERCE_INVALID");
  return result;
}
