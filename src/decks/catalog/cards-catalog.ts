import type { Cards } from "../../cards/index.ts";
import { sortDeckCatalogCards } from "./deck-catalog-order.ts";
import {
  adaptAssetDeckCard,
  mapDeckBuilderCard,
  type DeckBuilderCardView,
} from "./ocg-card-mapper.ts";

const CARDS_DECK_CATALOG_CACHE = new WeakMap<
  Cards,
  readonly DeckBuilderCardView[]
>();

export function cardsDeckCatalog(cards: Cards): readonly DeckBuilderCardView[] {
  const frozen = Object.isFrozen(cards);
  if (frozen) {
    const cached = CARDS_DECK_CATALOG_CACHE.get(cards);
    if (cached !== undefined) return cached;
  }
  const catalog = Object.freeze(
    sortDeckCatalogCards(
      cards.all().map((definition) =>
        mapDeckBuilderCard(
          adaptAssetDeckCard(
            {
              ...definition,
              setcodes: [...definition.setcodes],
              ot: definition.scope,
            },
            definition,
          ),
        ),
      ),
    ),
  );
  if (frozen) CARDS_DECK_CATALOG_CACHE.set(cards, catalog);
  return catalog;
}

export { validatePublishedDecks } from "../validation/validate-published-decks.ts";
