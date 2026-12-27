import type { CampaignProgress } from "../../modules/index.ts";
import type { DeckBuilderCardView } from "../../decks/catalog/index.ts";
import {
  isSetReleased,
  contentsOf,
  hasShopOffer,
  resolveCardRarity,
  shopProductById,
  shopSetById,
  type ShopSetData,
} from "../shop/data/shop-set-data.ts";
import { boosterSize } from "../shop/data/pack-generator.ts";
export interface StoryShopContext {
  readonly data: ShopSetData;
  readonly progress: CampaignProgress;
  readonly catalog?: ReadonlyMap<number, DeckBuilderCardView>;
}
import {
  CHOICE_RESPONSES,
  LATER_ACKNOWLEDGMENTS,
} from "../content/prologue.ts";
import type { StoryDocument } from "../ports/story-release.ts";
import type { StarterGrant } from "../decks/starter-grant.ts";
import {
  createInitialStoryState,
  rememberStoryStateTransition,
  type BattleResult,
  type ChoiceId,
  type LocationId,
  type OpenedCard,
  type ShopRarity,
  type StoryDeck,
  type StoryState,
  type StoryScreen,
} from "./story-state.ts";
import {
  isShopRarity,
  PACK_PRICE_DP,
  SELL_PRICE_DP,
  singlePriceDp,
} from "../shop/data/shop-pricing.ts";

export type StoryCommand =
  | { readonly type: "new-game"; readonly starterGrant: StarterGrant }
  | { readonly type: "continue" }
  | { readonly type: "load"; readonly slot: "manual" | "autosave" | "empty" }
  | { readonly type: "advance"; readonly inputId: number }
  | { readonly type: "choose"; readonly choice: ChoiceId }
  | { readonly type: "go-to-map" }
  | { readonly type: "select-location"; readonly locationId: LocationId }
  | { readonly type: "start-battle" }
  | { readonly type: "battle-result"; readonly result: BattleResult }
  | { readonly type: "continue-outcome" }
  | { readonly type: "acknowledge-reward" }
  | { readonly type: "open-shop" }
  | { readonly type: "leave-shop" }
  | {
      readonly type: "shop-navigate";
      readonly to: "greeting" | "browse" | "sell";
    }
  | {
      readonly type: "buy-packs";
      readonly setId: string;
      readonly count: number;
      /* Resolved by the caller from the fetched set list, which this reducer
         never sees — `StoryApp.svelte` owns that fetch. An id the data does
         not name resolves to `false`, so one field carries both guards. */
      readonly released: boolean;
    }
  | { readonly type: "view-set-cards"; readonly setId: string }
  | {
      readonly type: "buy-single";
      readonly code: number;
      readonly rarity: ShopRarity;
    }
  | {
      readonly type: "open-boosters";
      readonly picks: readonly {
        readonly setId: string;
        readonly count: number;
      }[];
      readonly cards: readonly OpenedCard[];
      readonly mode: "sequential" | "all";
    }
  | { readonly type: "acknowledge-opened" }
  | { readonly type: "finish-opening" }
  | {
      readonly type: "sell-cards";
      /* The receipt names what is being sold, never what it is worth: the
         price belongs to the rarity ladder this reducer owns. */
      readonly items: readonly {
        readonly code: number;
        readonly quantity: number;
        readonly rarity: ShopRarity;
      }[];
    }
  /* Deck editing is an economy change like buying a pack: it goes through the
     reducer so the save that snapshots the wallet snapshots the deck list with
     it. Each command addresses a deck by id, and every one of them answers an
     id it cannot resolve by changing nothing. */
  | { readonly type: "deck-create"; readonly deck: StoryDeck }
  | { readonly type: "deck-save"; readonly deck: StoryDeck }
  | { readonly type: "deck-delete"; readonly id: string }
  | { readonly type: "deck-set-default"; readonly id: string | null }
  | { readonly type: "reset" };

type ReducerStoryDocument = Pick<
  StoryDocument,
  "choiceResponses" | "laterAcknowledgments"
> &
  Partial<Pick<StoryDocument, "beats" | "chain">>;

interface StoryDocumentLookup {
  readonly beatsRef: StoryDocument["beats"] | undefined;
  readonly chainRef: StoryDocument["chain"] | undefined;
  readonly beatIndexById: ReadonlyMap<string, number>;
  readonly nodeByBeatId: ReadonlyMap<
    string,
    NonNullable<StoryDocument["chain"]>["nodes"][number]
  >;
}

const documentLookupCache = new WeakMap<
  ReducerStoryDocument,
  StoryDocumentLookup
>();

function storyDocumentLookup(
  document: ReducerStoryDocument,
): StoryDocumentLookup {
  const cached = documentLookupCache.get(document);
  if (
    cached !== undefined &&
    cached.beatsRef === document.beats &&
    cached.chainRef === document.chain
  ) {
    return cached;
  }
  const beatIndexById = new Map<string, number>();
  if (document.beats !== undefined) {
    for (let i = 0; i < document.beats.length; i++) {
      const id = document.beats[i]!.id;
      if (!beatIndexById.has(id)) beatIndexById.set(id, i);
    }
  }
  const nodeByBeatId = new Map<
    string,
    NonNullable<StoryDocument["chain"]>["nodes"][number]
  >();
  if (document.chain !== undefined) {
    for (let i = 0; i < document.chain.nodes.length; i++) {
      const node = document.chain.nodes[i]!;
      if (!nodeByBeatId.has(node.beatId)) nodeByBeatId.set(node.beatId, node);
    }
  }
  const lookup: StoryDocumentLookup = {
    beatsRef: document.beats,
    chainRef: document.chain,
    beatIndexById,
    nodeByBeatId,
  };
  documentLookupCache.set(document, lookup);
  return lookup;
}

export function reduceStory(
  state: StoryState,
  command: StoryCommand,
  document?: ReducerStoryDocument,
  shop?: StoryShopContext,
): StoryState {
  return rememberStoryStateTransition(
    state,
    reduceStoryCommand(state, command, document, shop),
  );
}

function reduceStoryCommand(
  state: StoryState,
  command: StoryCommand,
  document?: ReducerStoryDocument,
  shop?: StoryShopContext,
): StoryState {
  switch (command.type) {
    case "new-game": {
      /* The one place a deck is ever given away. A save that already exists is
         never reached from here — `new-game` replaces the state wholesale, and
         an older save arrives through the migration, which fills an empty deck
         list rather than a granted one. */
      const initial = createInitialStoryState();
      const { deck, collection } = command.starterGrant;
      return {
        ...initial,
        narrativeIndex: document?.chain
          ? (storyDocumentLookup(document).beatIndexById.get(
              document.chain.entryBeatId,
            ) ?? -1)
          : initial.narrativeIndex,
        ...(document?.chain
          ? { visitedBeatIds: [document.chain.entryBeatId] }
          : {}),
        screen: "narrative",
        savedScreen: "narrative",
        progressExists: true,
        decks: [deck],
        defaultDeckId: deck.id,
        collection: { ...initial.collection, ...collection },
      };
    }
    case "continue":
      return state.progressExists
        ? { ...state, screen: state.savedScreen }
        : state;
    case "load":
      if (command.slot === "empty") return state;
      return {
        ...state,
        progressExists: true,
        screen: command.slot === "manual" ? "narrative" : "map",
        savedScreen: command.slot === "manual" ? "narrative" : "map",
        narrativeIndex: command.slot === "manual" ? 18 : state.narrativeIndex,
      };
    case "advance":
      if (state.screen !== "narrative" || state.lastInputId === command.inputId)
        return state;
      if (document?.chain) {
        const lookup = storyDocumentLookup(document);
        const currentBeatId = document.beats?.[state.narrativeIndex]?.id;
        const node =
          currentBeatId === undefined
            ? undefined
            : lookup.nodeByBeatId.get(currentBeatId);
        if (!node || node.choices.length) return state;
        if (node.next === null)
          return {
            ...state,
            screen: "map",
            savedScreen: "map",
            lastInputId: command.inputId,
          };
        return {
          ...state,
          visitedBeatIds: [
            ...(state.visitedBeatIds ?? [node.beatId]),
            node.next,
          ].slice(-500),
          narrativeIndex: lookup.beatIndexById.get(node.next) ?? -1,
          lastInputId: command.inputId,
        };
      }
      return {
        ...state,
        narrativeIndex: state.narrativeIndex + 1,
        lastInputId: command.inputId,
      };
    case "choose":
      if (document?.chain && state.screen === "narrative") {
        const lookup = storyDocumentLookup(document);
        const currentBeatId = document.beats?.[state.narrativeIndex]?.id;
        const node =
          currentBeatId === undefined
            ? undefined
            : lookup.nodeByBeatId.get(currentBeatId);
        const selected = node?.choices.find((c) => c.id === command.choice);
        if (!selected) return state;
        return {
          ...state,
          visitedBeatIds: [
            ...(state.visitedBeatIds ?? [node!.beatId]),
            selected.target,
          ].slice(-500),
          choice: command.choice,
          choiceResponse: document.choiceResponses[command.choice] ?? null,
          narrativeIndex: lookup.beatIndexById.get(selected.target) ?? -1,
        };
      }
      if (
        state.screen !== "narrative" ||
        state.choice !== null ||
        !Object.hasOwn(
          document?.choiceResponses ?? CHOICE_RESPONSES,
          command.choice,
        )
      )
        return state;
      return {
        ...state,
        choice: command.choice,
        choiceResponse:
          (document?.choiceResponses ?? CHOICE_RESPONSES)[command.choice] ??
          null,
      };
    case "go-to-map":
      return {
        ...state,
        screen: "map",
        savedScreen: "map",
        laterAcknowledgment:
          state.choice === null
            ? null
            : ((document?.laterAcknowledgments ?? LATER_ACKNOWLEDGMENTS)[
                state.choice
              ] ?? null),
      };
    case "select-location": {
      if (state.screen !== "map") return state;
      const location = state.locations.find(
        ({ id }) => id === command.locationId,
      );
      if (location?.access !== "available") return state;
      if (command.locationId === "card-shop") {
        return { ...state, screen: "shop-greeting", shopReturnScreen: "map" };
      }
      return {
        ...state,
        screen: "pre-battle",
        encounterId: command.locationId,
      };
    }
    case "start-battle":
      return state.screen === "pre-battle"
        ? { ...state, screen: "battle-mock" }
        : state;
    case "battle-result":
      if (state.screen !== "battle-mock") return state;
      return {
        ...state,
        screen: "outcome",
        outcome: command.result,
        outcomeScene: outcomeScene(command.result),
      };
    case "continue-outcome":
      if (state.screen !== "outcome") return state;
      if (state.outcome === "abort" || state.outcome === "failure")
        return { ...state, screen: "map" };
      if (state.outcome !== "win" && state.outcome !== "loss") return state;
      return state.rewardGranted
        ? { ...state, screen: "map", savedScreen: "map" }
        : { ...state, screen: "reward", rewardGranted: true };
    case "acknowledge-reward":
      if (state.screen !== "reward" || state.rewardAcknowledged) return state;
      return {
        ...state,
        screen: "map",
        savedScreen: "map",
        rewardAcknowledged: true,
        encounterId: null,
        objective: "Signal decoded — inspect the newly opened Archive route",
        locations: state.locations.map((location) =>
          location.id === "old-arena"
            ? { ...location, completed: true }
            : location.id === "archive"
              ? { ...location, access: "available" }
              : location,
        ),
      };
    case "open-shop":
      if (state.screen !== "narrative" && state.screen !== "map") return state;
      return {
        ...state,
        screen: "shop-greeting",
        shopReturnScreen: state.screen,
      };
    case "leave-shop":
      if (!state.screen.startsWith("shop-")) return state;
      return {
        ...state,
        screen: state.shopReturnScreen ?? "map",
        shopReturnScreen: null,
      };
    case "shop-navigate": {
      if (!state.screen.startsWith("shop-")) return state;
      const screenMap: Record<"greeting" | "browse" | "sell", StoryScreen> = {
        greeting: "shop-greeting",
        browse: "shop-browse",
        sell: "shop-sell",
      };
      const next = { ...state, screen: screenMap[command.to] };
      return command.to === "browse" ? { ...next, shopSetId: null } : next;
    }
    case "view-set-cards": {
      if (state.screen !== "shop-browse") return state;
      return { ...state, screen: "shop-cards", shopSetId: command.setId };
    }
    case "buy-single": {
      if (state.screen !== "shop-cards") return state;
      if (!isShopRarity(command.rarity)) return state;
      const offer = shopSetById(
        shop?.data ?? null,
        state.shopSetId,
      )?.cards.find((card) => card.code === command.code);
      if (
        shop !== undefined &&
        (shop.data.singles === false || offer === undefined)
      )
        return state;
      const price =
        shop?.data.economy === undefined
          ? singlePriceDp(offer?.rarity ?? command.rarity)
          : shop.data.economy.sellPrices[offer!.rarity] *
            shop.data.economy.singlesMultiplier;
      if (
        !Number.isSafeInteger(price) ||
        !Number.isSafeInteger((state.collection[command.code] ?? 0) + 1)
      )
        return state;
      if (state.dp < price) return state;
      return {
        ...state,
        dp: state.dp - price,
        collection: {
          ...state.collection,
          [command.code]: (state.collection[command.code] ?? 0) + 1,
        },
      };
    }
    case "buy-packs": {
      if (state.screen !== "shop-browse") return state;
      const { setId, count } = command;
      /* ADR-035 §1 makes `released` the progression switch, so the shelf
         guards the wallet too: a set that is not for sale yet cannot be
         bought, whatever screen a tampered save arrives on. The browse screen
         also refuses it, but a presentation early-return is not an authority.
         Audit F4, issue #4. */
      if (
        shop === undefined
          ? command.released !== true
          : !isSetReleased(shop.data, setId, shop.progress)
      )
        return state;
      if (!Number.isInteger(count) || count < 1) return state;
      const cost =
        count *
        (shopSetById(shop?.data ?? null, setId)?.priceDp ?? PACK_PRICE_DP);
      if (
        !Number.isSafeInteger(count) ||
        !Number.isSafeInteger(cost) ||
        !Number.isSafeInteger((state.boosters[setId] ?? 0) + count)
      )
        return state;
      if (state.dp < cost) return state;
      return {
        ...state,
        dp: state.dp - cost,
        boosters: {
          ...state.boosters,
          [setId]: (state.boosters[setId] ?? 0) + count,
        },
      };
    }
    case "open-boosters": {
      if (!state.screen.startsWith("shop-")) return state;
      const { picks, cards, mode } = command;
      if (picks.length > 1000 || cards.length > 100000) return state;
      const packSizes: number[] = [];
      if (shop !== undefined) {
        let cursor = 0;
        for (const pick of picks) {
          const contents = contentsOf(shop.data, pick.setId);
          const product = shopProductById(shop.data, pick.setId);
          if (
            !contents.length ||
            !Number.isSafeInteger(pick.count) ||
            pick.count < 1 ||
            pick.count > 1000
          )
            return state;
          const size = boosterSize(product);
          for (let index = 0; index < pick.count; index++) {
            if (packSizes.length >= 1000) return state;
            packSizes.push(size);
            if (cursor + size > cards.length) return state;
            for (let offset = 0; offset < size; offset++) {
              const card = cards[cursor + offset]!;
              if (!hasShopOffer(shop.data, pick.setId, card.code, card.rarity))
                return state;
            }
            cursor += size;
          }
        }
        if (cursor !== cards.length) return state;
      }
      /* Totalled per set before anything is checked: two picks naming one set
         each pass a per-pick check the pair cannot pass together, and the
         shelf would go negative. */
      const wanted = new Map<string, number>();
      for (const { setId, count } of picks) {
        if (!Number.isInteger(count) || count < 1) return state;
        const total = (wanted.get(setId) ?? 0) + count;
        if (!Number.isSafeInteger(total)) return state;
        wanted.set(setId, total);
      }
      for (const [setId, count] of wanted)
        if ((state.boosters[setId] ?? 0) < count) return state;
      const boosters: Record<string, number> = { ...state.boosters };
      for (const [setId, count] of wanted) {
        const remaining = (boosters[setId] ?? 0) - count;
        if (remaining === 0) delete boosters[setId];
        else boosters[setId] = remaining;
      }
      /* The pack leaves the shelf and its cards join the collection in this
         one reduction, which is what `feedback-vn.md` item 5 is actually
         asking for: the reveal that follows can be walked out of, reloaded
         through or crashed out of, and the player is owed nothing either way.
         Credit the cards when the reveal ends instead and finishing the
         ceremony becomes the thing that pays out.

         The other half of that contract is that nothing downstream may add a
         card — not `finish-opening`, not `acknowledge-opened` — or the same
         pull lands twice. `test/unit/story/credit-at-open.test.ts` holds
         both halves. */
      const collection: Record<number, number> = { ...state.collection };
      for (const { code } of cards) {
        collection[code] = (collection[code] ?? 0) + 1;
        if (!Number.isSafeInteger(collection[code])) return state;
      }
      return {
        ...state,
        boosters,
        collection,
        openedCards: cards,
        ...(shop === undefined ? {} : { openedPackSizes: packSizes }),
        openingMode: mode,
        screen: mode === "sequential" ? "shop-opening" : "shop-results",
      };
    }
    /* Reachable from the reveal as well as from the results list: one pack has
       no results list to acknowledge, so its Back button ends the opening from
       the reveal itself. Either way this only clears the visit's scratch
       fields — the cards were credited by `open-boosters` and are not touched
       here. */
    case "acknowledge-opened":
      if (state.screen !== "shop-results" && state.screen !== "shop-opening")
        return state;
      return {
        ...state,
        screen: "shop-browse",
        openedCards: null,
        ...(state.openedPackSizes === undefined
          ? {}
          : { openedPackSizes: null }),
        openingMode: null,
      };
    case "finish-opening":
      if (state.screen !== "shop-opening") return state;
      return { ...state, screen: "shop-results" };
    case "sell-cards": {
      if (state.screen !== "shop-sell") return state;
      /* Totalled per code before anything is checked: two rows naming one
         card each pass a per-row check the pair cannot pass together, and the
         collection would go negative — a save this build can no longer
         read. */
      const wanted = new Map<number, number>();
      for (const { code, quantity, rarity } of command.items) {
        if (
          !Number.isInteger(quantity) ||
          quantity < 1 ||
          !isShopRarity(rarity)
        )
          return state;
        const total = (wanted.get(code) ?? 0) + quantity;
        if (!Number.isSafeInteger(total)) return state;
        wanted.set(code, total);
      }
      for (const [code, quantity] of wanted)
        if ((state.collection[code] ?? 0) < quantity) return state;
      const collection: Record<number, number> = { ...state.collection };
      let dp = state.dp;
      for (const { code, quantity, rarity } of command.items) {
        const resolved =
          shop === undefined
            ? rarity
            : resolveCardRarity(code, shop.data, shop.catalog?.get(code));
        dp +=
          quantity *
          (shop?.data.economy?.sellPrices ?? SELL_PRICE_DP)[resolved];
        if (!Number.isSafeInteger(dp)) return state;
      }
      for (const [code, quantity] of wanted) {
        const remaining = (collection[code] ?? 0) - quantity;
        if (remaining === 0) delete collection[code];
        else collection[code] = remaining;
      }
      return { ...state, dp, collection };
    }
    case "deck-create": {
      /* Two decks under one id would make every later replace and delete
         ambiguous, and the deck that lost would be one the player built. */
      if (state.decks.some(({ id }) => id === command.deck.id)) return state;
      return { ...state, decks: [...state.decks, command.deck] };
    }
    case "deck-save": {
      /* An unknown id is an editor holding a deck this save no longer has —
         deleted in another tab, or a draft from a save that was loaded over.
         Appending it would undo the deletion. */
      if (!state.decks.some(({ id }) => id === command.deck.id)) return state;
      return {
        ...state,
        decks: state.decks.map((deck) =>
          deck.id === command.deck.id ? command.deck : deck,
        ),
      };
    }
    case "deck-delete": {
      if (!state.decks.some(({ id }) => id === command.id)) return state;
      return {
        ...state,
        decks: state.decks.filter(({ id }) => id !== command.id),
        /* A default pointing at a deck that no longer exists would send the
           next duel looking for it. */
        defaultDeckId:
          state.defaultDeckId === command.id ? null : state.defaultDeckId,
      };
    }
    case "deck-set-default": {
      if (command.id === null) return { ...state, defaultDeckId: null };
      return state.decks.some(({ id }) => id === command.id)
        ? { ...state, defaultDeckId: command.id }
        : state;
    }
    case "reset":
      return createInitialStoryState();
  }
}

function outcomeScene(result: BattleResult): string {
  switch (result) {
    case "win":
      return "The arena signal fractures beneath your final attack.";
    case "loss":
      return "Your field fades, but the signal opens a channel instead of closing one.";
    case "abort":
      return "The duel pauses safely. Retry or return when ready.";
    case "failure":
      return "Technical failure interrupted the simulation; no story defeat occurred.";
  }
}
