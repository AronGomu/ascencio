import type { DeckBuilderCardView } from "./ocg-card-mapper.ts";
import { compareDeckCatalogCards } from "./deck-catalog-order.ts";
import type { DeckCatalogFilters } from "./deck-catalog-types.ts";

export { compareDeckCatalogCards } from "./deck-catalog-order.ts";

export interface DeckCatalogIndex {
  readonly cards: readonly DeckBuilderCardView[];
  readonly lowerNames: readonly string[];
}

const IMMUTABLE_INDEXES = new WeakMap<
  readonly DeckBuilderCardView[],
  DeckCatalogIndex
>();
const SORT_ORDERS = new WeakMap<DeckCatalogIndex, readonly number[]>();

function exactSortOrder(index: DeckCatalogIndex): readonly number[] {
  return Object.freeze(
    Array.from({ length: index.cards.length }, (_, offset) => offset).sort(
      (left, right) =>
        compareDeckCatalogCards(index.cards[left]!, index.cards[right]!),
    ),
  );
}

export function deckCatalogSortOrder(
  index: DeckCatalogIndex,
): readonly number[] {
  const cached = SORT_ORDERS.get(index);
  if (cached !== undefined) return cached;
  const order = exactSortOrder(index);
  SORT_ORDERS.set(index, order);
  return order;
}

export function buildDeckCatalogIndex(
  source: readonly DeckBuilderCardView[],
): DeckCatalogIndex {
  const cached = Object.isFrozen(source)
    ? IMMUTABLE_INDEXES.get(source)
    : undefined;
  if (cached) return cached;
  const cards = new Array<DeckBuilderCardView>(source.length);
  const lowerNames = new Array<string>(source.length);
  const order = new Array<number>(source.length);
  let sourceSorted = true;
  for (let offset = 0; offset < source.length; offset++) {
    const card = source[offset]!;
    cards[offset] = card;
    lowerNames[offset] = card.name.toLowerCase();
    order[offset] = offset;
    if (
      sourceSorted &&
      offset > 0 &&
      compareDeckCatalogCards(source[offset - 1]!, card) > 0
    )
      sourceSorted = false;
  }
  if (!sourceSorted)
    order.sort((left, right) =>
      compareDeckCatalogCards(cards[left]!, cards[right]!),
    );
  const index = Object.freeze({
    cards: Object.freeze(cards),
    lowerNames: Object.freeze(lowerNames),
  });
  SORT_ORDERS.set(index, Object.freeze(order));
  if (Object.isFrozen(source)) IMMUTABLE_INDEXES.set(source, index);
  return index;
}

export function filterQuickDeckCatalogIndex(
  index: DeckCatalogIndex,
  filters: DeckCatalogFilters,
  isAvailable: (card: DeckBuilderCardView) => boolean,
): readonly DeckBuilderCardView[] {
  const order = deckCatalogSortOrder(index);
  const { cards, lowerNames } = index;
  const name = filters.name.trim().toLowerCase();
  const out: DeckBuilderCardView[] = [];
  if (filters.types.length === 0) {
    if (name.length === 0) {
      for (let position = 0; position < order.length; position++) {
        const card = cards[order[position]!]!;
        if (isAvailable(card)) out.push(card);
      }
    } else {
      for (let position = 0; position < order.length; position++) {
        const offset = order[position]!;
        const card = cards[offset]!;
        if (lowerNames[offset]!.includes(name) && isAvailable(card))
          out.push(card);
      }
    }
    return Object.freeze(out);
  }
  let family: string | null = null;
  let attribute: string | null = null;
  let race: string | null = null;
  const subtypes: string[] = [];
  for (const tag of filters.types)
    switch (tag.category) {
      case "family":
        if (family !== null && family !== tag.value) return Object.freeze([]);
        family = tag.value;
        break;
      case "attribute":
        if (attribute !== null && attribute !== tag.value)
          return Object.freeze([]);
        attribute = tag.value;
        break;
      case "race":
        if (race !== null && race !== tag.value) return Object.freeze([]);
        race = tag.value;
        break;
      case "subtype":
        if (!subtypes.includes(tag.value)) subtypes.push(tag.value);
    }
  cardLoop: for (let position = 0; position < order.length; position++) {
    const offset = order[position]!;
    if (name.length > 0 && !lowerNames[offset]!.includes(name)) continue;
    const card = cards[offset]!;
    if (family !== null && card.family !== family) continue;
    if (attribute !== null && card.attribute !== attribute) continue;
    if (race !== null && card.race !== race) continue;
    for (let subtype = 0; subtype < subtypes.length; subtype++)
      if (!card.subtypes.includes(subtypes[subtype]!)) continue cardLoop;
    if (!isAvailable(card)) continue;
    out.push(card);
  }
  return Object.freeze(out);
}
