import type { CommerceContent, ShopDefinition } from "./content.ts";
import { mergeCommerce } from "./validation.ts";

export interface CommerceModule {
  readonly id: string;
  readonly dependencies: readonly string[];
  readonly sets: readonly string[];
  readonly commerce?: CommerceContent | undefined;
  readonly shopId?: string | undefined;
  readonly selectedSetIds?: readonly string[] | undefined;
}
/** Only declared dependency closures can supply references; installation order is irrelevant. */
export function validateCommerceStack(
  modules: readonly CommerceModule[],
): void {
  const byId = new Map<string, CommerceModule>();
  const modulesById = new Map<string, CommerceModule[]>();
  const allCommerce: CommerceContent[] = [];
  for (let i = 0; i < modules.length; i++) {
    const mod = modules[i]!;
    byId.set(mod.id, mod);
    let bucket = modulesById.get(mod.id);
    if (bucket === undefined) {
      bucket = [];
      modulesById.set(mod.id, bucket);
    }
    bucket.push(mod);
    if (mod.commerce !== undefined) allCommerce.push(mod.commerce);
  }
  /* Validates global shape, bounds, ID uniqueness, and global cross-references once. */
  mergeCommerce(allCommerce);

  const economyOwner = new Map<string, string>();
  const boosterInfo = new Map<
    string,
    { readonly moduleId: string; readonly setId: string }
  >();
  const shopInfo = new Map<
    string,
    { readonly moduleId: string; readonly shop: ShopDefinition }
  >();
  const setProviders = new Map<string, string[]>();
  for (let i = 0; i < modules.length; i++) {
    const mod = modules[i]!;
    for (let s = 0; s < mod.sets.length; s++) {
      const setId = mod.sets[s]!;
      let providers = setProviders.get(setId);
      if (providers === undefined) {
        providers = [];
        setProviders.set(setId, providers);
      }
      providers.push(mod.id);
    }
    const commerce = mod.commerce;
    if (commerce === undefined) continue;
    for (let e = 0; e < commerce.economies.length; e++)
      economyOwner.set(commerce.economies[e]!.id, mod.id);
    for (let b = 0; b < commerce.boosters.length; b++) {
      const booster = commerce.boosters[b]!;
      boosterInfo.set(booster.id, { moduleId: mod.id, setId: booster.setId });
    }
    for (let s = 0; s < commerce.shops.length; s++) {
      const shop = commerce.shops[s]!;
      shopInfo.set(shop.id, { moduleId: mod.id, shop });
    }
  }

  for (let i = 0; i < modules.length; i++) {
    const mod = modules[i]!;
    const ids = new Set<string>();
    const visit = (id: string): void => {
      if (ids.has(id)) return;
      const current = byId.get(id);
      if (!current) throw new Error("COMMERCE_DEPENDENCY_MISSING");
      ids.add(id);
      for (let d = 0; d < current.dependencies.length; d++)
        visit(current.dependencies[d]!);
    };
    visit(mod.id);

    /* 1. Verify every shop in the dependency closure resolves its economy and
       offer boosters within the closure (matches per-closure `mergeCommerce`). */
    for (const closureId of ids) {
      const group = modulesById.get(closureId)!;
      for (let g = 0; g < group.length; g++) {
        const commerce = group[g]!.commerce;
        if (commerce === undefined) continue;
        for (let s = 0; s < commerce.shops.length; s++) {
          const shop = commerce.shops[s]!;
          const econMod = economyOwner.get(shop.economyId);
          if (econMod === undefined || !ids.has(econMod))
            throw new Error("COMMERCE_INVALID");
          for (let o = 0; o < shop.offers.length; o++) {
            const booster = boosterInfo.get(shop.offers[o]!.boosterId);
            if (booster === undefined || !ids.has(booster.moduleId))
              throw new Error("COMMERCE_INVALID");
          }
        }
      }
    }

    /* 2. Verify every booster in the dependency closure targets a set declared
       by a module in the closure (matches per-closure `validateCommerce`). */
    for (const closureId of ids) {
      const group = modulesById.get(closureId)!;
      for (let g = 0; g < group.length; g++) {
        const commerce = group[g]!.commerce;
        if (commerce === undefined) continue;
        for (let b = 0; b < commerce.boosters.length; b++) {
          const providers = setProviders.get(commerce.boosters[b]!.setId);
          if (providers === undefined)
            throw new Error("COMMERCE_REFERENCE_MISSING");
          let found = false;
          for (let p = 0; p < providers.length; p++) {
            if (ids.has(providers[p]!)) {
              found = true;
              break;
            }
          }
          if (!found) throw new Error("COMMERCE_REFERENCE_MISSING");
        }
      }
    }

    /* 3. Verify the module's selected shop and every offer's backing set. */
    if (mod.shopId !== undefined) {
      const entry = shopInfo.get(mod.shopId);
      if (entry === undefined || !ids.has(entry.moduleId))
        throw new Error("COMMERCE_SHOP_MISSING");
      if (entry.shop.offers.length > 0) {
        if (mod.selectedSetIds === undefined || mod.selectedSetIds.length === 0)
          throw new Error("COMMERCE_SHOP_MISSING");
        const selectedSets = new Set(mod.selectedSetIds);
        for (let o = 0; o < entry.shop.offers.length; o++) {
          const booster = boosterInfo.get(entry.shop.offers[o]!.boosterId);
          if (booster === undefined || !selectedSets.has(booster.setId))
            throw new Error("COMMERCE_SHOP_MISSING");
        }
      }
    }
  }
}
