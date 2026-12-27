import { storyCardOwnership } from "../decks/card-ownership.ts";
import type { StoryState } from "../model/story-state.ts";

/** One deck a sale would leave holding cards the save no longer owns, and the
    sold cards that would do it. Named by deck rather than by card because that
    is what the player has to go and fix. */
export interface SaleDeckImpact {
  readonly deckId: string;
  readonly deckName: string;
  readonly codes: readonly number[];
}

/** Which decks this sale would turn illegal, asked before it is dispatched.

    Counterfactual, not post-hoc: ownership is read twice, once off the save as
    it stands and once off the collection as the sale would leave it, and a
    deck is named only for a card that crosses between the two. Validating
    after the fact answers a different question — it would blame this sale for
    a deck that was already over its owned copies, and send the player to
    repair something the sale never touched.

    The same count `validateDeckDraft` takes, so the warning here and the
    `not-owned` badge on the deck library cannot disagree: copies are totalled
    across Main, Extra and Side, because a card sleeved into two zones is still
    two copies of one card the save has to own (ADR-050).

    Selling stays unrestricted — this only informs. A caller that ignores the
    answer sells exactly what it would have sold. */
export function decksBrokenBySale(
  state: StoryState,
  items: readonly { readonly code: number; readonly quantity: number }[],
): readonly SaleDeckImpact[] {
  if (state.decks.length === 0 || items.length === 0) return [];
  /* Totalled per code before anything is projected, exactly as the reducer
     totals the receipt: two rows naming one card are one sale of both. */
  const soldQuantity = new Map<number, number>();
  for (let i = 0; i < items.length; i++) {
    const { code, quantity } = items[i]!;
    if (quantity > 0)
      soldQuantity.set(code, (soldQuantity.get(code) ?? 0) + quantity);
  }
  if (soldQuantity.size === 0) return [];

  const owned = storyCardOwnership(state);
  let orderByCode: Map<number, number> | null = null;
  const getOrderByCode = (): Map<number, number> => {
    if (orderByCode === null) {
      orderByCode = new Map<number, number>();
      let order = 0;
      for (const code of soldQuantity.keys()) orderByCode.set(code, order++);
    }
    return orderByCode;
  };

  const impacts: SaleDeckImpact[] = [];
  const used = new Map<number, number>();
  const countZone = (zone: readonly number[]): void => {
    for (let i = 0; i < zone.length; i++) {
      const code = zone[i]!;
      if (soldQuantity.has(code)) used.set(code, (used.get(code) ?? 0) + 1);
    }
  };
  for (let i = 0; i < state.decks.length; i++) {
    const deck = state.decks[i]!;
    used.clear();
    countZone(deck.main);
    countZone(deck.extra);
    countZone(deck.side);
    if (used.size === 0) continue;
    const codes: number[] = [];
    for (const [code, count] of used) {
      const ownedBefore = owned.ownedCount(code);
      if (ownedBefore === 0 || count > ownedBefore) continue;
      /* Never below zero: the stepper caps at what is owned and the reducer
         refuses a receipt that would go further, and a negative count is a
         collection no reader of this save is allowed to see. */
      const ownedAfter = Math.max(0, ownedBefore - soldQuantity.get(code)!);
      if (count > ownedAfter) codes.push(code);
    }
    if (codes.length > 1) {
      const order = getOrderByCode();
      codes.sort((a, b) => order.get(a)! - order.get(b)!);
    }
    if (codes.length > 0)
      impacts.push({ deckId: deck.id, deckName: deck.name, codes });
  }
  return impacts;
}
