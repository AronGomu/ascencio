import { validOpenedPackSizes } from "../model/opened-pack-sizes.ts";
/* Current slot vocabulary, save labels and strict Story/deck predicates.
   Structural user-envelope validation lives in stored-story-envelope.ts. */

import { PROLOGUE } from "../content/prologue.ts";
import {
  STORY_SCREENS,
  type StoryScreen,
  type StoryState,
} from "../model/story-state.ts";

import type { StorySlotKey } from "./generation-contracts.ts";
import type { PersistedStoryState } from "./persisted-story-contracts.ts";

/** Every slot the store recognises. A key outside this list is never written,
    so a forged or future key reads as empty instead of resurrecting a record
    the current build cannot interpret. */
export const STORY_SLOT_KEYS: readonly StorySlotKey[] = Object.freeze([
  "manual:1",
  "manual:2",
  "manual:3",
  "autosave",
  "checkpoint:pre-duel",
] as const);

const STORY_SLOT_SET = new Set<string>(STORY_SLOT_KEYS);
const STORY_SCREEN_SET = new Set<string>(STORY_SCREENS);
const STORY_RARITY_SET = new Set<string>([
  "common",
  "rare",
  "super-rare",
  "ultra-rare",
  "secret-rare",
  "ultimate-rare",
  "ghost-rare",
]);
const STORY_OUTCOME_SET = new Set<unknown>([
  null,
  "win",
  "loss",
  "abort",
  "failure",
]);
/* Both handoff fields accept `undefined` as well as `null`: a save written
   before the duel handoff existed carries neither key, and reading that as
   corruption would cost a player progress this build can resume perfectly
   well. `restoreStoryState` normalises them on the way back in. */
const STORY_ENCOUNTER_SET = new Set<unknown>([
  undefined,
  null,
  "old-arena",
  "archive",
  "hidden-gate",
]);
const VALID_LOCATION_IDS = new Set([
  "old-arena",
  "archive",
  "hidden-gate",
  "card-shop",
]);
const REQUIRED_LOCATION_IDS = ["old-arena", "archive", "hidden-gate"] as const;
const MAX_SAFE_INT_STRING = "9007199254740991";

export function isStorySlotKey(value: unknown): value is StorySlotKey {
  return typeof value === "string" && STORY_SLOT_SET.has(value);
}

const SCREEN_LABELS: Readonly<Record<StoryScreen, string>> = Object.freeze({
  title: "Title",
  load: "Load",
  narrative: "Prologue",
  map: "City map",
  "pre-battle": "Old Arena",
  "battle-mock": "Duel",
  outcome: "Outcome",
  reward: "Reward",
  end: "End of the prologue",
  "shop-greeting": "Card shop",
  "shop-browse": "Card shop",
  "shop-cards": "Card shop",
  "shop-sell": "Card shop",
  "shop-opening": "Card shop",
  "shop-results": "Card shop",
});

/** Where a save resumes from, in the player's words. Derived rather than
    stored, so a chapter rename never has to migrate existing records. */
export function storyChapterLabel(state: StoryState): string {
  return `${PROLOGUE.title} · ${SCREEN_LABELS[state.savedScreen]}`;
}

function isCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

/* The wallet, what the player owns, and the shop visit in progress. A stored
   balance that is not a whole non-negative number, or an inventory holding
   something other than counts, is a record this build must not resume from:
   the economy is the one part of the state a player could otherwise forge. */
function isEconomy(state: Record<string, unknown>): boolean {
  return (
    isCount(state.dp) &&
    validOpenedPackSizes(state.openedPackSizes, state.openedCards) &&
    isCountRecord(state.boosters, isSetIdKey) &&
    isCountRecord(state.collection, isCardCodeKey) &&
    (state.shopReturnScreen === null ||
      (typeof state.shopReturnScreen === "string" &&
        STORY_SCREEN_SET.has(state.shopReturnScreen))) &&
    (state.shopSetId === null || typeof state.shopSetId === "string") &&
    (state.openedCards === null ||
      (Array.isArray(state.openedCards) &&
        state.openedCards.every((card) => {
          if (typeof card !== "object" || card === null) return false;
          const opened = card as Record<string, unknown>;
          return (
            isCount(opened.code) &&
            typeof opened.rarity === "string" &&
            STORY_RARITY_SET.has(opened.rarity)
          );
        }))) &&
    (state.openingMode === null ||
      state.openingMode === "sequential" ||
      state.openingMode === "all")
  );
}

/* The decks this save owns, and which one it duels with. A deck the editor
   cannot open is a deck the player built and then lost, so each record is
   checked field by field like the economy — and two decks under one id are
   refused outright, because every command that edits or deletes a deck
   addresses it by id and one of the pair would be unreachable.

   `defaultDeckId` is checked as an id, not as a pointer: a default naming a
   deck this save no longer has costs one pick screens ignore, while calling
   that record corrupt costs the player the save. */
function isDeckLibrary(state: Record<string, unknown>): boolean {
  const decks = state.decks;
  if (!Array.isArray(decks)) return false;
  const ids = new Set<string>();
  for (let i = 0; i < decks.length; i += 1) {
    const item = decks[i];
    if (!isStoryDeck(item)) return false;
    const id = (item as { id: string }).id;
    if (ids.has(id)) return false;
    ids.add(id);
  }
  return (
    state.defaultDeckId === null || typeof state.defaultDeckId === "string"
  );
}

/** Exported so the deck repository can refuse a record before it is written:
    a deck this predicate rejects makes the whole save unreadable, and the
    editor's own validator is stricter in ways the save does not care about. */
export function isStoryDeck(value: unknown): boolean {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    return false;
  const deck = value as Record<string, unknown>;
  return (
    deck.schemaVersion === 1 &&
    typeof deck.id === "string" &&
    deck.id.length > 0 &&
    isCount(deck.revision) &&
    typeof deck.name === "string" &&
    typeof deck.createdAt === "string" &&
    typeof deck.updatedAt === "string" &&
    typeof deck.importedNeedsReview === "boolean" &&
    (deck.illustrationCardCode === undefined ||
      deck.illustrationCardCode === null ||
      isCount(deck.illustrationCardCode)) &&
    isCardCodeList(deck.main) &&
    isCardCodeList(deck.extra) &&
    isCardCodeList(deck.side) &&
    isDeckValidation(deck.validation)
  );
}

function isCardCodeList(value: unknown): boolean {
  if (!Array.isArray(value)) return false;
  for (let i = 0; i < value.length; i += 1) {
    if (!isCount(value[i])) return false;
  }
  return true;
}

/* The stored verdict is a cache rather than an authority — the editor
   recomputes it against the pinned ruleset — so only its shape is checked
   here. A verdict this build would now compute differently costs a
   revalidation, not a save. */
function isDeckValidation(value: unknown): boolean {
  if (typeof value !== "object" || value === null) return false;
  const summary = value as Record<string, unknown>;
  return (
    (summary.status === "valid" ||
      summary.status === "warnings" ||
      summary.status === "errors") &&
    Array.isArray(summary.issues) &&
    typeof summary.rulesetRevision === "string"
  );
}

/* Keys as well as values: an inventory is a record, and a key outside its
   own vocabulary is a record the screens cannot render. `Number("a")` is
   `NaN`, and two such keys collide into one `NaN` row, which takes the sell
   screen down mid-visit rather than at the door. */
function isCountRecord(
  value: unknown,
  isKey: (key: string) => boolean,
): boolean {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    return false;
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record);
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i]!;
    if (!isKey(key) || !isCount(record[key])) return false;
  }
  return true;
}

/** Zero-allocation check matching `Number.isSafeInteger(n) && n >= 0 && String(n) === key`. */
export function isCardCodeKey(key: string): boolean {
  const len = key.length;
  if (len === 0 || len > 16) return false;
  const first = key.charCodeAt(0);
  if (first === 48) return len === 1;
  if (first < 49 || first > 57) return false;
  for (let i = 1; i < len; i += 1) {
    const ch = key.charCodeAt(i);
    if (ch < 48 || ch > 57) return false;
  }
  return len < 16 || key <= MAX_SAFE_INT_STRING;
}

/** A shop set id. Unknown ids are refused when a pack is opened rather than
    here: a data file that drops a set must not cost a player their save. */
function isSetIdKey(key: string): boolean {
  return key.length > 0;
}

/** Additional constraints enforced by `isStoryState` beyond `isPersistableStoryState`.
    Allows callers that already validated `isPersistableStoryState` to avoid re-scanning
    `collection`, `boosters`, `decks`, and `openedCards`. */
export function isStrictStoryStateDelta(
  state: PersistedStoryState,
  beatCount = PROLOGUE.beats.length,
): state is StoryState {
  if (
    state.narrativeIndex >= beatCount ||
    !STORY_ENCOUNTER_SET.has(state.encounterId)
  )
    return false;
  const deckIds = new Set<string>();
  for (let i = 0; i < state.decks.length; i += 1) {
    const id = state.decks[i]!.id;
    if (deckIds.has(id)) return false;
    deckIds.add(id);
  }
  const locationIds = new Set<string>();
  for (let i = 0; i < state.locations.length; i += 1) {
    const id = state.locations[i]!.id;
    if (!VALID_LOCATION_IDS.has(id) || locationIds.has(id)) return false;
    locationIds.add(id);
  }
  for (let i = 0; i < REQUIRED_LOCATION_IDS.length; i += 1) {
    if (!locationIds.has(REQUIRED_LOCATION_IDS[i]!)) return false;
  }
  return true;
}

/* Carried over unchanged from the browser-storage record this replaced: a save
   is only resumable if every screen, beat index and map node in it is one the
   current content actually has. */
export function isStoryState(
  value: unknown,
  beatCount = PROLOGUE.beats.length,
): value is StoryState {
  if (typeof value !== "object" || value === null) return false;
  const state = value as Record<string, unknown>;
  if (
    typeof state.screen !== "string" ||
    !STORY_SCREEN_SET.has(state.screen) ||
    !(
      state.previousScreen === null ||
      (typeof state.previousScreen === "string" &&
        STORY_SCREEN_SET.has(state.previousScreen))
    ) ||
    typeof state.savedScreen !== "string" ||
    !STORY_SCREEN_SET.has(state.savedScreen) ||
    typeof state.progressExists !== "boolean" ||
    !(
      state.visitedBeatIds === undefined ||
      (Array.isArray(state.visitedBeatIds) &&
        state.visitedBeatIds.length <= 500 &&
        state.visitedBeatIds.every(
          (id) => typeof id === "string" && id.length > 0 && id.length <= 256,
        ))
    ) ||
    !Number.isSafeInteger(state.narrativeIndex) ||
    (state.narrativeIndex as number) < 0 ||
    (state.narrativeIndex as number) >= beatCount ||
    !(
      state.lastInputId === null ||
      (Number.isSafeInteger(state.lastInputId) &&
        (state.lastInputId as number) >= 0)
    ) ||
    !(
      state.choice === null ||
      (typeof state.choice === "string" &&
        state.choice.length > 0 &&
        state.choice.length <= 256)
    ) ||
    !(
      state.choiceResponse === null || typeof state.choiceResponse === "string"
    ) ||
    !(
      state.laterAcknowledgment === null ||
      typeof state.laterAcknowledgment === "string"
    ) ||
    !STORY_OUTCOME_SET.has(state.outcome) ||
    !(state.outcomeScene === null || typeof state.outcomeScene === "string") ||
    typeof state.rewardGranted !== "boolean" ||
    typeof state.rewardAcknowledged !== "boolean" ||
    typeof state.objective !== "string" ||
    !STORY_ENCOUNTER_SET.has(state.encounterId) ||
    !(
      state.pendingHandoffId === null ||
      state.pendingHandoffId === undefined ||
      typeof state.pendingHandoffId === "string"
    ) ||
    !Array.isArray(state.locations) ||
    !isEconomy(state) ||
    !isDeckLibrary(state)
  )
    return false;
  const locationIds = new Set<string>();
  const validLocations = state.locations.every((location) => {
    if (typeof location !== "object" || location === null) return false;
    const item = location as Record<string, unknown>;
    if (typeof item.id !== "string" || locationIds.has(item.id)) return false;
    locationIds.add(item.id);
    return (
      VALID_LOCATION_IDS.has(item.id) &&
      typeof item.access === "string" &&
      (item.access === "available" ||
        item.access === "locked" ||
        item.access === "hidden") &&
      typeof item.completed === "boolean"
    );
  });
  return (
    validLocations &&
    REQUIRED_LOCATION_IDS.every((id) => locationIds.has(id)) &&
    locationIds.size === state.locations.length
  );
}
