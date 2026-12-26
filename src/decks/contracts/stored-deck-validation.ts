import type {
  DeckAutosaveRecord,
  DeckCardLists,
  DeckHistory,
  DeckRecord,
  StoredDeck,
} from "../deck-contracts.ts";

const ISSUE_CODES = new Set([
  "main-under-minimum",
  "main-over-maximum",
  "extra-over-maximum",
  "side-over-maximum",
  "copy-limit",
  "forbidden",
  "wrong-zone",
  "missing-card",
  "not-owned",
  "unsupported-card",
  "empty-extra",
  "empty-side",
  "ruleset-changed",
  "import-review",
]);

const STORED_DECK_KEYS = ["deck", "history"] as const;
const DECK_RECORD_KEYS = [
  "schemaVersion",
  "id",
  "revision",
  "name",
  "createdAt",
  "updatedAt",
  "validation",
  "importedNeedsReview",
  "illustrationCardCode",
  "main",
  "extra",
  "side",
] as const;
const DECK_HISTORY_KEYS = ["undo", "redo", "nextSequence"] as const;
const DECK_UPDATE_KEYS = [
  "id",
  "deckId",
  "sequence",
  "createdAt",
  "before",
  "after",
  "beforeImportedNeedsReview",
  "afterImportedNeedsReview",
  "beforeIllustrationCardCode",
  "afterIllustrationCardCode",
  "reason",
] as const;
const VALIDATION_KEYS = ["status", "issues", "rulesetRevision"] as const;
const AUTOSAVE_REQUIRED_KEYS = [
  "id",
  "deckId",
  "deckName",
  "createdAt",
  "main",
  "extra",
  "side",
] as const;
const AUTOSAVE_WITH_ILLUSTRATION_KEYS = [
  ...AUTOSAVE_REQUIRED_KEYS,
  "illustrationCardCode",
] as const;
const UPDATE_REASONS = new Set([
  "add",
  "remove",
  "move",
  "import",
  "restore",
  "sort",
  "illustration",
]);
const VALIDATION_STATUSES = new Set(["valid", "warnings", "errors"]);
const ISSUE_ALLOWED_KEYS = new Set([
  "id",
  "severity",
  "code",
  "message",
  "zone",
  "cardCode",
]);
const ISSUE_ZONES = new Set(["main", "extra", "side"]);

export function isStoredDeck(value: unknown): value is StoredDeck {
  return (
    exact(value, STORED_DECK_KEYS) &&
    isDeckRecord(value.deck) &&
    isDeckHistory(value.history)
  );
}

/** Validates only the active deck inside a `{ deck, history }` envelope (for listing). */
export function isStoredDeckWithValidDeck(
  value: unknown,
): value is { readonly deck: DeckRecord; readonly history: unknown } {
  return exact(value, STORED_DECK_KEYS) && isDeckRecord(value.deck);
}

export function isDeckAutosaveRecord(
  value: unknown,
): value is DeckAutosaveRecord {
  if (!record(value)) return false;
  const expected = Object.hasOwn(value, "illustrationCardCode")
    ? AUTOSAVE_WITH_ILLUSTRATION_KEYS
    : AUTOSAVE_REQUIRED_KEYS;
  if (!exactRecordChecked(value, expected)) return false;
  return (
    nonempty(value.id) &&
    nonempty(value.deckId) &&
    typeof value.deckName === "string" &&
    nonempty(value.createdAt) &&
    cardLists(value) &&
    (value.illustrationCardCode === undefined ||
      value.illustrationCardCode === null ||
      positive(value.illustrationCardCode))
  );
}

export function isDeckRecord(value: unknown): value is DeckRecord {
  if (!exact(value, DECK_RECORD_KEYS)) return false;
  return (
    value.schemaVersion === 1 &&
    nonempty(value.id) &&
    positive(value.revision) &&
    typeof value.name === "string" &&
    nonempty(value.createdAt) &&
    nonempty(value.updatedAt) &&
    cardLists(value) &&
    validation(value.validation) &&
    typeof value.importedNeedsReview === "boolean" &&
    (value.illustrationCardCode === null ||
      positive(value.illustrationCardCode))
  );
}

function isDeckHistory(value: unknown): value is DeckHistory {
  if (!exact(value, DECK_HISTORY_KEYS)) return false;
  if (!dense(value.undo) || !dense(value.redo) || !count(value.nextSequence))
    return false;
  for (let i = 0; i < value.undo.length; i += 1)
    if (!update(value.undo[i])) return false;
  for (let i = 0; i < value.redo.length; i += 1)
    if (!update(value.redo[i])) return false;
  return true;
}

function update(value: unknown): boolean {
  if (!exact(value, DECK_UPDATE_KEYS)) return false;
  return (
    nonempty(value.id) &&
    nonempty(value.deckId) &&
    count(value.sequence) &&
    nonempty(value.createdAt) &&
    cardLists(value.before) &&
    cardLists(value.after) &&
    typeof value.beforeImportedNeedsReview === "boolean" &&
    typeof value.afterImportedNeedsReview === "boolean" &&
    nullableCardCode(value.beforeIllustrationCardCode) &&
    nullableCardCode(value.afterIllustrationCardCode) &&
    typeof value.reason === "string" &&
    UPDATE_REASONS.has(value.reason)
  );
}

function validation(value: unknown): boolean {
  if (!exact(value, VALIDATION_KEYS)) return false;
  if (
    typeof value.status !== "string" ||
    !VALIDATION_STATUSES.has(value.status) ||
    !dense(value.issues) ||
    typeof value.rulesetRevision !== "string"
  )
    return false;
  for (let i = 0; i < value.issues.length; i += 1) {
    const issue = value.issues[i];
    if (!record(issue)) return false;
    if (
      !Object.hasOwn(issue, "id") ||
      !Object.hasOwn(issue, "severity") ||
      !Object.hasOwn(issue, "code") ||
      !Object.hasOwn(issue, "message")
    )
      return false;
    for (const key in issue) {
      if (Object.hasOwn(issue, key) && !ISSUE_ALLOWED_KEYS.has(key))
        return false;
    }
    if (
      !nonempty(issue.id) ||
      (issue.severity !== "warning" && issue.severity !== "error") ||
      typeof issue.code !== "string" ||
      !ISSUE_CODES.has(issue.code) ||
      typeof issue.message !== "string" ||
      (issue.zone !== undefined &&
        (typeof issue.zone !== "string" || !ISSUE_ZONES.has(issue.zone))) ||
      (issue.cardCode !== undefined && !positive(issue.cardCode))
    )
      return false;
  }
  return true;
}

function cardLists(value: unknown): value is DeckCardLists {
  return (
    record(value) &&
    positiveCardArray(value.main) &&
    positiveCardArray(value.extra) &&
    positiveCardArray(value.side)
  );
}
function positiveCardArray(value: unknown): value is number[] {
  if (!Array.isArray(value)) return false;
  for (let index = 0; index < value.length; index += 1) {
    if (!Object.hasOwn(value, index)) return false;
    const item = value[index];
    if (typeof item !== "number" || !Number.isSafeInteger(item) || item <= 0)
      return false;
  }
  return true;
}
function nullableCardCode(value: unknown): boolean {
  return value === null || positive(value);
}
function count(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}
function positive(value: unknown): value is number {
  return count(value) && value > 0;
}
function nonempty(value: unknown): value is string {
  return (
    typeof value === "string" && value.length > 0 && value.length <= 65_536
  );
}
function dense(value: unknown): value is unknown[] {
  if (!Array.isArray(value)) return false;
  for (let index = 0; index < value.length; index += 1)
    if (!Object.hasOwn(value, index)) return false;
  return true;
}
function record(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}
const hasOwnEnumerable = Object.prototype.propertyIsEnumerable;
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
function exact<K extends string>(
  value: unknown,
  keys: readonly K[],
): value is Record<K, unknown> {
  if (!record(value)) return false;
  return exactRecordChecked(value, keys);
}
