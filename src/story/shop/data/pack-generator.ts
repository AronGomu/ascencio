import type { OpenedCard, ShopRarity } from "../../model/story-state.ts";
import type { BoosterProduct } from "../../../modules/index.ts";
import type { ShopCardOffer } from "./shop-rarity.ts";
import { PACK_SIZE } from "./shop-pricing.ts";

interface CompiledPool {
  readonly count: number;
  readonly cards: readonly ShopCardOffer[];
  readonly uniform: boolean;
  readonly totalWeight: number;
  readonly prefixWeights: Float64Array | null;
}

function compilePools(
  contents: readonly ShopCardOffer[],
  product?: BoosterProduct,
): readonly CompiledPool[] {
  if (product !== undefined) {
    const compiled: CompiledPool[] = [];
    for (let s = 0; s < product.slots.length; s++) {
      const slot = product.slots[s]!;
      const weightByRarity = new Map<ShopRarity, number>();
      for (let r = 0; r < slot.rarities.length; r++) {
        const entry = slot.rarities[r]!;
        weightByRarity.set(entry.rarity, entry.weight);
      }
      const cards: ShopCardOffer[] = [];
      const weights: number[] = [];
      let allUnitWeight = true;
      let totalWeight = 0;
      for (let i = 0; i < contents.length; i++) {
        const card = contents[i]!;
        const weight = weightByRarity.get(card.rarity);
        if (weight !== undefined) {
          cards.push(card);
          weights.push(weight);
          if (weight !== 1) allUnitWeight = false;
          totalWeight += weight;
        }
      }
      if (cards.length === 0) {
        compiled.push({
          count: slot.count,
          cards: contents,
          uniform: true,
          totalWeight: contents.length,
          prefixWeights: null,
        });
      } else if (allUnitWeight) {
        compiled.push({
          count: slot.count,
          cards,
          uniform: true,
          totalWeight: cards.length,
          prefixWeights: null,
        });
      } else {
        const prefixWeights = new Float64Array(cards.length);
        let acc = 0;
        for (let i = 0; i < weights.length; i++) {
          acc += weights[i]!;
          prefixWeights[i] = acc;
        }
        compiled.push({
          count: slot.count,
          cards,
          uniform: false,
          totalWeight,
          prefixWeights,
        });
      }
    }
    return compiled;
  }
  const commons: ShopCardOffer[] = [];
  const rare: ShopCardOffer[] = [];
  for (let i = 0; i < contents.length; i++) {
    const card = contents[i]!;
    if (card.rarity === "common") commons.push(card);
    else rare.push(card);
  }
  const commonPool = commons.length > 0 ? commons : contents;
  const rarePool = rare.length > 0 ? rare : contents;
  return [
    {
      count: PACK_SIZE - 1,
      cards: commonPool,
      uniform: true,
      totalWeight: commonPool.length,
      prefixWeights: null,
    },
    {
      count: 1,
      cards: rarePool,
      uniform: true,
      totalWeight: rarePool.length,
      prefixWeights: null,
    },
  ];
}

function drawFromPools(
  compiled: readonly CompiledPool[],
  random: () => number,
  out: OpenedCard[],
  startCursor: number,
): number {
  let cursor = startCursor;
  for (let p = 0; p < compiled.length; p++) {
    const pool = compiled[p]!;
    const { count, cards, uniform, totalWeight, prefixWeights } = pool;
    for (let index = 0; index < count; index++) {
      const value = random();
      if (!Number.isFinite(value) || value < 0 || value >= 1)
        throw new Error("PACK_RANDOM_INVALID");
      let selected: ShopCardOffer;
      if (uniform) {
        selected = cards[Math.floor(value * totalWeight)]!;
      } else {
        const target = value * totalWeight;
        let lo = 0;
        let hi = cards.length - 1;
        while (lo < hi) {
          const mid = (lo + hi) >>> 1;
          if (prefixWeights![mid]! > target) hi = mid;
          else lo = mid + 1;
        }
        selected = cards[lo]!;
      }
      out[cursor++] = { code: selected.code, rarity: selected.rarity };
    }
  }
  return cursor;
}

export function boosterSize(product?: BoosterProduct): number {
  if (product === undefined) return PACK_SIZE;
  let sum = 0;
  for (let i = 0; i < product.slots.length; i++) sum += product.slots[i]!.count;
  return sum;
}

export function expectedPackResale(
  contents: readonly ShopCardOffer[],
  sellPrice: (card: ShopCardOffer) => number,
  product?: BoosterProduct,
): number {
  if (!contents.length) return 0;
  if (product !== undefined) {
    let total = 0;
    for (let s = 0; s < product.slots.length; s++) {
      const slot = product.slots[s]!;
      const weightByRarity = new Map<ShopRarity, number>();
      for (let r = 0; r < slot.rarities.length; r++) {
        const entry = slot.rarities[r]!;
        weightByRarity.set(entry.rarity, entry.weight);
      }
      let weightedSum = 0;
      let weightTotal = 0;
      for (let i = 0; i < contents.length; i++) {
        const card = contents[i]!;
        const weight = weightByRarity.get(card.rarity);
        if (weight !== undefined) {
          weightedSum += weight * sellPrice(card);
          weightTotal += weight;
        }
      }
      if (weightTotal === 0) {
        for (let i = 0; i < contents.length; i++)
          weightedSum += sellPrice(contents[i]!);
        weightTotal = contents.length;
      }
      total += (slot.count * weightedSum) / weightTotal;
    }
    return total;
  }
  let commonSum = 0;
  let commonCount = 0;
  let rareSum = 0;
  let rareCount = 0;
  for (let i = 0; i < contents.length; i++) {
    const card = contents[i]!;
    const price = sellPrice(card);
    if (card.rarity === "common") {
      commonSum += price;
      commonCount += 1;
    } else {
      rareSum += price;
      rareCount += 1;
    }
  }
  const allSum = commonSum + rareSum;
  const allCount = contents.length;
  const commonMean =
    commonCount > 0 ? commonSum / commonCount : allSum / allCount;
  const rareMean = rareCount > 0 ? rareSum / rareCount : allSum / allCount;
  return (PACK_SIZE - 1) * commonMean + rareMean;
}

export function generatePack(
  contents: readonly ShopCardOffer[],
  random: () => number,
  product?: BoosterProduct,
): readonly OpenedCard[] {
  if (!contents.length) return [];
  const compiled = compilePools(contents, product);
  const out = new Array<OpenedCard>(boosterSize(product));
  drawFromPools(compiled, random, out, 0);
  return out;
}

export function openablePicks<T extends { setId: string; count: number }>(
  picks: readonly T[],
  contentsOf: (id: string) => readonly ShopCardOffer[],
): readonly T[] {
  return picks.filter((pick) => contentsOf(pick.setId).length > 0);
}

export function openBoosters(
  picks: readonly { setId: string; count: number }[],
  contentsOf: (id: string) => readonly ShopCardOffer[],
  random: () => number,
  productOf?: (id: string) => BoosterProduct | undefined,
): readonly OpenedCard[] {
  const contentsCache = new Map<string, readonly ShopCardOffer[]>();
  const getContents = (setId: string): readonly ShopCardOffer[] => {
    let cached = contentsCache.get(setId);
    if (cached === undefined) {
      cached = contentsOf(setId);
      contentsCache.set(setId, cached);
    }
    return cached;
  };
  const eligible: { setId: string; count: number }[] = [];
  for (let i = 0; i < picks.length; i++) {
    const pick = picks[i]!;
    if (getContents(pick.setId).length > 0) eligible.push(pick);
  }
  if (eligible.length > 1000) return [];
  const compiledBySetId = new Map<
    string,
    { readonly pools: readonly CompiledPool[]; readonly packSize: number }
  >();
  let total = 0;
  let packs = 0;
  for (let i = 0; i < eligible.length; i++) {
    const { setId, count } = eligible[i]!;
    if (!Number.isSafeInteger(count) || count < 1 || count > 1000) return [];
    let compiled = compiledBySetId.get(setId);
    if (compiled === undefined) {
      const product = productOf?.(setId);
      compiled = {
        pools: compilePools(getContents(setId), product),
        packSize: boosterSize(product),
      };
      compiledBySetId.set(setId, compiled);
    }
    packs += count;
    total += count * compiled.packSize;
    if (packs > 1000 || total > 100000) return [];
  }
  const result = new Array<OpenedCard>(total);
  let cursor = 0;
  for (let i = 0; i < eligible.length; i++) {
    const { setId, count } = eligible[i]!;
    const { pools } = compiledBySetId.get(setId)!;
    for (let index = 0; index < count; index++) {
      cursor = drawFromPools(pools, random, result, cursor);
    }
  }
  return result;
}
