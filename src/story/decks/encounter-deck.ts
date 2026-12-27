/* The deck a story encounter hands the duel.

   `pre-battle-decks.ts` decides which of a save's decks the briefing offers;
   this turns the one that was chosen into the `ValidatedDeckSnapshot` the
   `BattleRequest` carries. Both read the same three inputs — the live catalog,
   the pinned ruleset and the save's own ownership — so a deck the briefing
   refused can never resolve here, and the gate is a rule rather than a screen.

   Installed gameplay is passed in from the shell gate. Resolving against an
   empty or unrelated catalog calls installed cards missing, so every caller
   derives the catalog from that same exact content set. */

import {
  cardCode,
  type CardDefinition,
  type Cards,
} from "../../cards/index.ts";
import { cardsDeckCatalog } from "../../decks/catalog/index.ts";
import {
  catalogByCode,
  type PinnedDeckRuleset,
} from "../../decks/validation/index.ts";
import { emptyDeckHistory } from "../../decks/editing/index.ts";
import { resolveDeck, type ValidatedDeckSnapshot } from "../../decks/index.ts";
import type { StoryState } from "../model/story-state.ts";
import { storyCardOwnership } from "./card-ownership.ts";

/**
 * The save's chosen deck as the duel takes it, or `null` when it cannot be
 * fielded.
 *
 * One `null` for every reason — no default, a default naming a deck the save
 * no longer has, a deck that breaks a build rule, a deck built from cards the
 * save has since sold. The caller's answer is the same in all four: this
 * encounter does not start, and the player is sent back to choose again.
 */
export async function encounterDeck(
  state: StoryState,
  cards: Cards,
  ruleset: PinnedDeckRuleset,
): Promise<ValidatedDeckSnapshot | null> {
  const chosen = state.decks.find(({ id }) => id === state.defaultDeckId);
  if (chosen === undefined) return null;
  const definitions: CardDefinition[] = [];
  const seen = new Set<number>();
  for (const zone of [chosen.main, chosen.extra, chosen.side]) {
    for (const code of zone) {
      if (seen.has(code)) continue;
      seen.add(code);
      if (!Number.isSafeInteger(code) || code <= 0) continue;
      const definition = cards.get(cardCode(code));
      if (definition !== undefined) definitions.push(definition);
    }
  }
  const subsetCards: Cards = {
    get: (code) => cards.get(code),
    all: () => definitions,
  };
  const catalog = catalogByCode(cardsDeckCatalog(subsetCards));
  /* A reader over the save rather than the story's own `DeckRepository`: this
     resolves one deck and writes nothing, and the repository's other half is a
     dispatch-and-persist loop no read has any business holding. */
  const resolved = await resolveDeck(
    chosen.id,
    {
      load: () =>
        Promise.resolve({ deck: chosen, history: emptyDeckHistory() }),
    },
    catalog,
    ruleset,
    storyCardOwnership(state),
  );
  return resolved.type === "ready" ? resolved.deck : null;
}
