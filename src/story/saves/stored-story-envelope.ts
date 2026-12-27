import { validOpenedPackSizes } from "../model/opened-pack-sizes.ts";
import { isContentComposition } from "../../storage/index.ts";
import { validFacts, stableReference } from "../../modules/index.ts";
import type {
  PersistedStoryState,
  PersistedStoryEnvelope,
  StoredStoryReadResult,
} from "./persisted-story-contracts.ts";
import { STORY_SCREENS } from "../model/story-state.ts";
import { isCardCodeKey, isStoryDeck } from "./story-save-contracts.ts";
import type { StorySlotKey } from "./generation-contracts.ts";

const ENVELOPE_KEYS = [
  "schemaVersion",
  "slot",
  "revision",
  "savedAt",
  "state",
  "story",
] as const;
const STATE_KEYS = [
  "screen",
  "previousScreen",
  "savedScreen",
  "progressExists",
  "narrativeIndex",
  "lastInputId",
  "choice",
  "choiceResponse",
  "laterAcknowledgment",
  "locations",
  "outcome",
  "outcomeScene",
  "rewardGranted",
  "rewardAcknowledged",
  "objective",
  "encounterId",
  "pendingHandoffId",
  "dp",
  "boosters",
  "collection",
  "decks",
  "defaultDeckId",
  "shopReturnScreen",
  "shopSetId",
  "openedCards",
  "openingMode",
] as const;
const STATE_REQUIRED_SET = new Set<string>(STATE_KEYS);
const STATE_OPTIONAL_SET = new Set<string>([
  "visitedBeatIds",
  "openedPackSizes",
]);
const STORY_REQUIRED_SET = new Set<string>([
  "chapterId",
  "contentId",
  "revision",
  "completedChapterIds",
]);
const STORY_OPTIONAL_SET = new Set<string>([
  "facts",
  "factsSchemaVersion",
  "beatId",
  "contentComposition",
]);
const LOCATION_KEYS = ["id", "access", "completed"] as const;
const OPENED_CARD_KEYS = ["code", "rarity"] as const;
const DECK_KNOWN_PRIMITIVE_KEYS = new Set([
  "schemaVersion",
  "id",
  "revision",
  "name",
  "createdAt",
  "updatedAt",
  "importedNeedsReview",
  "illustrationCardCode",
  "main",
  "extra",
  "side",
  "validation",
]);
const VALIDATION_KNOWN_PRIMITIVE_KEYS = new Set([
  "status",
  "issues",
  "rulesetRevision",
]);
const SCREEN_SET = new Set<string>(STORY_SCREENS);
const OUTCOME_SET = new Set<unknown>([null, "win", "loss", "abort", "failure"]);
const RARITY_SET = new Set([
  "common",
  "rare",
  "super-rare",
  "ultra-rare",
  "secret-rare",
  "ultimate-rare",
  "ghost-rare",
]);
const hasOwnEnumerable = Object.prototype.propertyIsEnumerable;

export function isPersistableStoryState(
  value: unknown,
): value is PersistedStoryState {
  if (!plainRecord(value)) return false;
  if (
    !hasExactRequiredWithOptional(value, STATE_REQUIRED_SET, STATE_OPTIONAL_SET)
  )
    return false;
  const hasVisitedBeatIds = hasOwnEnumerable.call(value, "visitedBeatIds");
  const hasOpenedPackSizes = hasOwnEnumerable.call(value, "openedPackSizes");
  if (
    !hasString(SCREEN_SET, value.screen) ||
    !(
      value.previousScreen === null ||
      hasString(SCREEN_SET, value.previousScreen)
    ) ||
    !hasString(SCREEN_SET, value.savedScreen) ||
    typeof value.progressExists !== "boolean" ||
    !count(value.narrativeIndex) ||
    !(value.lastInputId === null || count(value.lastInputId)) ||
    !nullableReference(value.choice) ||
    !nullableString(value.choiceResponse) ||
    !nullableString(value.laterAcknowledgment) ||
    !OUTCOME_SET.has(value.outcome) ||
    !nullableString(value.outcomeScene) ||
    typeof value.rewardGranted !== "boolean" ||
    typeof value.rewardAcknowledged !== "boolean" ||
    typeof value.objective !== "string" ||
    !nullableReference(value.encounterId) ||
    !nullableReference(value.pendingHandoffId) ||
    !count(value.dp) ||
    !nullableReference(value.defaultDeckId) ||
    !(
      value.shopReturnScreen === null ||
      hasString(SCREEN_SET, value.shopReturnScreen)
    ) ||
    !nullableReference(value.shopSetId) ||
    !(
      value.openingMode === null ||
      value.openingMode === "sequential" ||
      value.openingMode === "all"
    )
  )
    return false;

  // Single-pass structural + JSON acyclicity/aliasing validation without re-scanning maps.
  const seen = new Set<object>();
  seen.add(value);

  if (hasVisitedBeatIds) {
    const visited = value.visitedBeatIds;
    if (!denseArray(visited) || visited.length > 500 || seen.has(visited))
      return false;
    seen.add(visited);
    for (let i = 0; i < visited.length; i += 1) {
      const id = visited[i];
      if (typeof id !== "string" || id.length === 0 || id.length > 256)
        return false;
    }
  }
  if (hasOpenedPackSizes) {
    const packSizes = value.openedPackSizes;
    if (packSizes === undefined) return false;
    if (!validOpenedPackSizes(packSizes, value.openedCards)) return false;
    if (packSizes !== null) {
      if (seen.has(packSizes)) return false;
      seen.add(packSizes);
    }
  }
  if (!countRecord(value.boosters, false, seen)) return false;
  if (!countRecord(value.collection, true, seen)) return false;
  if (!denseArray(value.decks) || seen.has(value.decks)) return false;
  seen.add(value.decks);
  for (let i = 0; i < value.decks.length; i += 1) {
    if (!validDeck(value.decks[i], seen)) return false;
  }
  if (!validOpenedCards(value.openedCards, seen)) return false;
  if (!denseArray(value.locations) || seen.has(value.locations)) return false;
  seen.add(value.locations);
  const locations = new Set<string>();
  for (let i = 0; i < value.locations.length; i += 1) {
    const location = value.locations[i];
    if (
      !exactRecord(location, LOCATION_KEYS) ||
      seen.has(location) ||
      !reference(location.id) ||
      locations.has(location.id) ||
      (location.access !== "available" &&
        location.access !== "locked" &&
        location.access !== "hidden") ||
      typeof location.completed !== "boolean"
    )
      return false;
    seen.add(location);
    locations.add(location.id);
  }
  return true;
}

export function parseStoredStoryEnvelope(
  slot: StorySlotKey,
  value: unknown,
  options?: { readonly clone?: boolean },
): StoredStoryReadResult {
  if (value === undefined) return { kind: "empty", slot };
  const corrupt = (): StoredStoryReadResult => ({
    kind: "corrupt",
    slot,
    reason: "Saved story envelope is invalid",
  });
  if (!plainRecord(value)) return corrupt();
  if (count(value.schemaVersion) && value.schemaVersion !== 6)
    return { kind: "incompatible", slot, found: value.schemaVersion };
  if (
    !exactRecordChecked(value, ENVELOPE_KEYS) ||
    value.schemaVersion !== 6 ||
    value.slot !== slot ||
    !positive(value.revision) ||
    !count(value.savedAt) ||
    !validStoryBinding(value.story) ||
    !isPersistableStoryState(value.state)
  )
    return corrupt();
  return {
    kind: "ready",
    envelope: (options?.clone === false
      ? value
      : structuredClone(value)) as unknown as PersistedStoryEnvelope,
  };
}

export function validStoryBinding(
  value: unknown,
): value is PersistedStoryEnvelope["story"] {
  if (
    !plainRecord(value) ||
    !hasExactRequiredWithOptional(value, STORY_REQUIRED_SET, STORY_OPTIONAL_SET)
  )
    return false;
  if (
    (value.facts !== undefined && !validFacts(value.facts)) ||
    (value.contentComposition !== undefined &&
      !isContentComposition(value.contentComposition)) ||
    (value.factsSchemaVersion !== undefined &&
      value.factsSchemaVersion !== 1) ||
    (value.beatId !== undefined && !stableReference(value.beatId))
  )
    return false;
  if (
    !reference(value.chapterId) ||
    !reference(value.contentId) ||
    !count(value.revision) ||
    !denseArray(value.completedChapterIds)
  )
    return false;
  const completedIds = new Set<string>();
  for (let i = 0; i < value.completedChapterIds.length; i += 1) {
    const id = value.completedChapterIds[i];
    if (!reference(id) || completedIds.has(id)) return false;
    completedIds.add(id);
  }
  return true;
}

function validDeck(value: unknown, seen: Set<object>): boolean {
  if (!isStoryDeck(value) || !plainRecord(value) || seen.has(value))
    return false;
  seen.add(value);
  if (
    hasOwnEnumerable.call(value, "illustrationCardCode") &&
    value.illustrationCardCode === undefined
  )
    return false;
  if (
    !denseArray(value.main) ||
    seen.has(value.main) ||
    !denseArray(value.extra) ||
    seen.has(value.extra) ||
    !denseArray(value.side) ||
    seen.has(value.side)
  )
    return false;
  seen.add(value.main);
  seen.add(value.extra);
  seen.add(value.side);
  const validation = value.validation;
  if (!plainRecord(validation) || seen.has(validation)) return false;
  seen.add(validation);
  if (!denseArray(validation.issues) || !jsonValue(validation.issues, seen))
    return false;
  for (const key in validation) {
    if (
      Object.hasOwn(validation, key) &&
      !VALIDATION_KNOWN_PRIMITIVE_KEYS.has(key)
    ) {
      const extra = validation[key];
      if (extra === undefined || !jsonValue(extra, seen)) return false;
    }
  }
  for (const key in value) {
    if (Object.hasOwn(value, key) && !DECK_KNOWN_PRIMITIVE_KEYS.has(key)) {
      const extra = value[key];
      if (extra === undefined || !jsonValue(extra, seen)) return false;
    }
  }
  return true;
}

function validOpenedCards(value: unknown, seen: Set<object>): boolean {
  if (value === null) return true;
  if (!denseArray(value) || seen.has(value)) return false;
  seen.add(value);
  for (let i = 0; i < value.length; i += 1) {
    const card = value[i];
    if (
      !exactRecord(card, OPENED_CARD_KEYS) ||
      seen.has(card) ||
      !count(card.code) ||
      typeof card.rarity !== "string" ||
      !RARITY_SET.has(card.rarity)
    )
      return false;
    seen.add(card);
  }
  return true;
}

function countRecord(
  value: unknown,
  numericKeys: boolean,
  seen: Set<object>,
): boolean {
  if (!plainRecord(value) || seen.has(value)) return false;
  seen.add(value);
  const keys = Object.keys(value);
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i]!;
    if (!count(value[key])) return false;
    if (numericKeys) {
      if (!isCardCodeKey(key)) return false;
    } else if (!reference(key)) {
      return false;
    }
  }
  return true;
}

function jsonValue(value: unknown, seen: Set<object>): boolean {
  if (value === null || typeof value === "string" || typeof value === "boolean")
    return true;
  if (typeof value === "number") return Number.isFinite(value);
  if (typeof value !== "object" || seen.has(value)) return false;
  seen.add(value);
  if (Array.isArray(value)) {
    if (!denseArray(value)) return false;
    for (let i = 0; i < value.length; i += 1)
      if (!jsonValue(value[i], seen)) return false;
    return true;
  }
  if (!plainRecord(value)) return false;
  for (const key in value) {
    if (!Object.hasOwn(value, key)) continue;
    const item = value[key];
    if (item === undefined || !jsonValue(item, seen)) return false;
  }
  return true;
}

function nullableString(value: unknown): boolean {
  return value === null || typeof value === "string";
}
function count(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}
function positive(value: unknown): value is number {
  return count(value) && value > 0;
}
function plainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}
function exactRecordChecked<K extends string>(
  value: Record<string, unknown>,
  keys: readonly K[],
): value is Record<K, unknown> {
  let ownCount = 0;
  for (const key in value) {
    if (Object.hasOwn(value, key)) ownCount += 1;
  }
  if (ownCount !== keys.length) return false;
  for (let i = 0; i < keys.length; i += 1) {
    if (!hasOwnEnumerable.call(value, keys[i]!)) return false;
  }
  return true;
}
function exactRecord<K extends string>(
  value: unknown,
  keys: readonly K[],
): value is Record<K, unknown> {
  if (!plainRecord(value)) return false;
  return exactRecordChecked(value, keys);
}
function hasExactRequiredWithOptional(
  value: Record<string, unknown>,
  required: ReadonlySet<string>,
  optional: ReadonlySet<string>,
): boolean {
  let requiredFound = 0;
  for (const key in value) {
    if (!Object.hasOwn(value, key)) continue;
    if (required.has(key)) requiredFound += 1;
    else if (!optional.has(key)) return false;
  }
  return requiredFound === required.size;
}
function denseArray(value: unknown): value is unknown[] {
  if (!Array.isArray(value)) return false;
  for (let index = 0; index < value.length; index += 1)
    if (!Object.hasOwn(value, index)) return false;
  return true;
}
function hasString(
  values: ReadonlySet<string>,
  value: unknown,
): value is string {
  return typeof value === "string" && values.has(value);
}

function reference(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= 256 &&
    !value.includes("\0")
  );
}
function nullableReference(value: unknown): boolean {
  return value === null || reference(value);
}
