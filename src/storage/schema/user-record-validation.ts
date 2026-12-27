import { isPersistedUiState } from "../../battle/ports/index.ts";
import {
  isDeckAutosaveRecord,
  isStoredDeck,
} from "../../decks/contracts/index.ts";
import { isShellSettings } from "../../shell/settings/index.ts";
import { isStoryPlaybackSettings } from "../../story/playback/index.ts";
import {
  parseStoredStoryEnvelope,
  type StorySlotKey,
} from "../../story/saves/index.ts";
import type { StorageResult } from "../contracts/package.ts";
import { isModPreferences } from "../mods/mod-preferences.ts";

export const USER_DATA_MAX_PAYLOAD_BYTES = 16 * 1024 * 1024;
const USER_NAMESPACES = new Set([
  "decks",
  "deck-meta",
  "deck-autosaves",
  "story",
  "preferences",
  "story-read-log",
]);
const STORY_SLOTS = new Set([
  "manual:1",
  "manual:2",
  "manual:3",
  "autosave",
  "checkpoint:pre-duel",
]);

export function utf8ByteLengthExceeds(
  value: string,
  maxBytes: number,
): boolean {
  // Each UTF-16 code unit encodes to at most 3 UTF-8 bytes (surrogate pair: 2 units -> 4 bytes).
  if (value.length * 3 <= maxBytes) return false;
  let bytes = 0;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 0x80) bytes += 1;
    else if (code < 0x800) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff && i + 1 < value.length) {
      const next = value.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        i += 1;
      } else {
        bytes += 3;
      }
    } else {
      bytes += 3;
    }
    if (bytes > maxBytes) return true;
  }
  return false;
}

export function validateUserRecordPayload(
  namespace: unknown,
  key: unknown,
  payload: unknown,
): StorageResult<unknown> {
  const result = validateUserRecordPayloadSerialized(namespace, key, payload);
  return result.kind === "failed"
    ? result
    : { kind: "ok", value: result.value.value };
}

export function validateUserRecordPayloadSerialized(
  namespace: unknown,
  key: unknown,
  payload: unknown,
): StorageResult<{ readonly value: unknown; readonly serialized: string }> {
  if (
    typeof namespace !== "string" ||
    !USER_NAMESPACES.has(namespace) ||
    typeof key !== "string" ||
    key.length === 0 ||
    key.length > 256 ||
    key.includes("\0")
  )
    return invalid();
  let serialized: string | undefined;
  try {
    serialized = JSON.stringify(payload);
  } catch {
    return invalid();
  }
  if (serialized === undefined) return invalid();
  if (utf8ByteLengthExceeds(serialized, USER_DATA_MAX_PAYLOAD_BYTES))
    return { kind: "failed", error: { code: "USER_DATA_TOO_LARGE" } };

  let valid = false;
  if (namespace === "decks") valid = isStoredDeck(payload);
  if (namespace === "deck-autosaves") valid = isDeckAutosaveRecord(payload);
  if (namespace === "deck-meta")
    valid =
      (key === "lastOpened" || key === "defaultDeck") &&
      (payload === null || (typeof payload === "string" && payload.length > 0));
  if (namespace === "story")
    valid =
      STORY_SLOTS.has(key) &&
      parseStoredStoryEnvelope(key as StorySlotKey, payload, { clone: false })
        .kind === "ready";
  if (namespace === "preferences") {
    if (key === "shell") valid = isShellSettings(payload);
    if (key === "battle-ui") valid = isPersistedUiState(payload);
    if (key === "story-playback") valid = isStoryPlaybackSettings(payload);
    if (key === "content-mods") valid = isModPreferences(payload);
  }
  if (namespace === "story-read-log")
    valid = key === "read" && readLog(payload);
  return valid
    ? { kind: "ok", value: { value: payload, serialized } }
    : invalid();
}

function readLog(value: unknown): boolean {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    return false;
  const record = value as Record<string, unknown>;
  let ownCount = 0;
  for (const key in record) {
    if (Object.hasOwn(record, key)) ownCount += 1;
  }
  if (
    ownCount !== 2 ||
    !Object.prototype.propertyIsEnumerable.call(record, "version") ||
    !Object.prototype.propertyIsEnumerable.call(record, "beats") ||
    record.version !== 1 ||
    !Array.isArray(record.beats)
  )
    return false;
  const seen = new Set<string>();
  for (let index = 0; index < record.beats.length; index += 1) {
    if (!Object.hasOwn(record.beats, index)) return false;
    const beat: unknown = record.beats[index];
    if (typeof beat !== "string" || beat.length === 0 || seen.has(beat))
      return false;
    seen.add(beat);
  }
  return true;
}
function invalid(): StorageResult<never> {
  return { kind: "failed", error: { code: "USER_DATA_INVALID" } };
}
