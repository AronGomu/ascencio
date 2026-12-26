import { userWriteLifecycle } from "../../storage/index.ts";
import type {
  StorageFailure,
  UserDataStore,
  UserRecord,
  ContentComposition,
} from "../../storage/index.ts";
import {
  isStorySlotKey,
  isStrictStoryStateDelta,
  storyChapterLabel,
} from "./story-save-contracts.ts";
import type {
  GenerationSaveRepository,
  StoryBinding,
  StorySaveEnvelope,
  StorySaveReadResult,
  StorySaveSummary,
  StorySaveWriteResult,
  StorySlotKey,
} from "./generation-contracts.ts";
import { parseStoredStoryEnvelope } from "./stored-story-envelope.ts";

export function createSqliteStoryRepository(
  store: UserDataStore,
  composition?: ContentComposition,
): GenerationSaveRepository {
  return {
    async read(slot) {
      if (!isStorySlotKey(slot)) return { kind: "empty", slot };
      const result = await store.readUser("story", slot);
      if (result.kind === "failed")
        return {
          kind: "corrupt",
          slot,
          reason: result.error.code,
        };
      const read = readRecord(slot, result.value);
      if (
        read.kind === "ready" &&
        read.envelope.story.contentComposition &&
        read.envelope.story.contentComposition.identity !==
          composition?.identity
      )
        return {
          kind: "incompatible",
          slot,
          found: 6,
          reason: "content-composition",
        };
      return read;
    },

    write(slot, state, expectedRevision, story) {
      let stateSnapshot: typeof state;
      let storySnapshot: StoryBinding;
      try {
        stateSnapshot = structuredClone(state);
        storySnapshot = structuredClone(story);
        if (
          storySnapshot.contentComposition &&
          storySnapshot.contentComposition.identity !== composition?.identity
        )
          return Promise.resolve({ kind: "failed", reason: "unknown" });
        if (composition?.requiredMods.length)
          storySnapshot = { ...storySnapshot, contentComposition: composition };
      } catch {
        return Promise.resolve({ kind: "failed", reason: "unknown" });
      }
      return userWriteLifecycle(store)
        .run(
          () =>
            writeSnapshot(
              store,
              slot,
              stateSnapshot,
              expectedRevision,
              storySnapshot,
            ),
          (result) =>
            result.kind === "failed"
              ? {
                  code:
                    result.reason === "quota"
                      ? "STORAGE_QUOTA_EXCEEDED"
                      : "STORAGE_UNAVAILABLE",
                }
              : null,
        )
        .catch((): StorySaveWriteResult => ({
          kind: "failed",
          reason: "unavailable",
        }));
    },

    async list() {
      let summaries: StorySaveSummary[];
      if (store.listUserProjected) {
        const result = await store.listUserProjected("story", (record) => {
          if (!isStorySlotKey(record.key)) return null;
          return summarizeRecord(record.key, record);
        });
        if (result.kind === "failed") throw storageError(result.error);
        summaries = result.value.filter(
          (entry): entry is StorySaveSummary => entry !== null,
        );
      } else {
        const result = await store.listUser("story");
        if (result.kind === "failed") throw storageError(result.error);
        summaries = result.value.flatMap((record) => {
          if (!isStorySlotKey(record.key)) return [];
          const summary = summarizeRecord(record.key, record);
          return summary === null ? [] : [summary];
        });
      }
      return Object.freeze(
        summaries.sort(
          (left, right) =>
            right.savedAt - left.savedAt || left.slot.localeCompare(right.slot),
        ),
      );
    },

    clear(slot, expectedRevision) {
      return userWriteLifecycle(store).run(async () => {
        if (!isStorySlotKey(slot)) return;
        for (let attempt = 0; attempt < 2; attempt += 1) {
          const current = await store.readUser("story", slot);
          if (current.kind === "failed") throw storageError(current.error);
          if (
            expectedRevision !== undefined &&
            (current.value?.revision ?? 0) !== expectedRevision
          )
            throw storageError({ code: "STORAGE_CONFLICT" });
          if (current.value === null) return;
          const result = await store.writeUser([
            {
              kind: "delete",
              namespace: "story",
              key: slot,
              expectedRevision: current.value.revision,
            },
          ]);
          if (result.kind === "ok") return;
          if (
            expectedRevision !== undefined ||
            result.error.code !== "STORAGE_CONFLICT"
          )
            throw storageError(result.error);
        }
        throw storageError({ code: "STORAGE_CONFLICT" });
      });
    },
  };
}

async function readExistingSlotStatus(
  store: UserDataStore,
  slot: StorySlotKey,
): Promise<
  | {
      readonly kind: "ok";
      readonly exists: boolean;
      readonly revision: number;
      readonly valid: boolean;
    }
  | { readonly kind: "failed"; readonly error: StorageFailure }
> {
  if (store.readUserProjected) {
    const projected = await store.readUserProjected("story", slot, (record) => {
      if (record === null) return { exists: false, revision: 0, valid: true };
      return {
        exists: true,
        revision: record.revision,
        valid: isValidPersistedEnvelope(slot, record),
      };
    });
    if (projected.kind === "failed") return projected;
    return { kind: "ok", ...projected.value };
  }
  const current = await store.readUser("story", slot);
  if (current.kind === "failed") return current;
  if (current.value === null)
    return { kind: "ok", exists: false, revision: 0, valid: true };
  return {
    kind: "ok",
    exists: true,
    revision: current.value.revision,
    valid: isValidPersistedEnvelope(slot, current.value),
  };
}

async function writeSnapshot(
  store: UserDataStore,
  slot: StorySlotKey,
  state: Parameters<GenerationSaveRepository["write"]>[1],
  expectedRevision: number | null,
  story: StoryBinding,
): Promise<StorySaveWriteResult> {
  if (
    !isStorySlotKey(slot) ||
    !(
      expectedRevision === null ||
      (Number.isSafeInteger(expectedRevision) && expectedRevision >= 0)
    )
  )
    return { kind: "failed", reason: "unknown" };
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const current = await readExistingSlotStatus(store, slot);
    if (current.kind === "failed") return writeFailure(current.error);
    if (current.exists && !current.valid)
      return { kind: "failed", reason: "unknown" };
    if (expectedRevision !== null && expectedRevision !== current.revision)
      return { kind: "stale", currentRevision: current.revision };
    const revision = current.revision + 1;
    const envelope: StorySaveEnvelope = {
      schemaVersion: 6,
      slot,
      revision,
      savedAt: Date.now(),
      state,
      story,
    };
    const parsed = parseStoredStoryEnvelope(slot, envelope, { clone: false });
    if (
      parsed.kind !== "ready" ||
      !isStrictStoryStateDelta(parsed.envelope.state, Number.MAX_SAFE_INTEGER)
    )
      return { kind: "failed", reason: "unknown" };
    const result = await store.writeUser([
      {
        kind: "put",
        namespace: "story",
        key: slot,
        expectedRevision: current.exists ? current.revision : null,
        payload: envelope,
      },
    ]);
    if (result.kind === "ok") return { kind: "written", revision };
    if (result.error.code !== "STORAGE_CONFLICT")
      return writeFailure(result.error);
    if (expectedRevision !== null) {
      const latest = await readExistingSlotStatus(store, slot);
      return latest.kind === "ok"
        ? {
            kind: "stale",
            currentRevision: latest.revision,
          }
        : writeFailure(latest.error);
    }
  }
  return { kind: "failed", reason: "unknown" };
}

function readRecord(
  slot: StorySlotKey,
  record: UserRecord | null,
): StorySaveReadResult {
  if (record === null) return { kind: "empty", slot };
  const parsed = parseStoredStoryEnvelope(slot, record.payload);
  if (parsed.kind !== "ready") return parsed;
  if (parsed.envelope.revision !== record.revision)
    return {
      kind: "corrupt",
      slot,
      reason: "Saved story revision does not match storage revision",
    };
  const value = parsed.envelope;
  if (!isStrictStoryStateDelta(value.state, Number.MAX_SAFE_INTEGER))
    return { kind: "incompatible", slot, found: 6 };
  return {
    kind: "ready",
    envelope: {
      schemaVersion: 6,
      slot: value.slot,
      revision: value.revision,
      savedAt: value.savedAt,
      state: value.state,
      story: value.story,
    },
  };
}

function summarizeRecord(
  slot: StorySlotKey,
  record: UserRecord,
): StorySaveSummary | null {
  const parsed = parseStoredStoryEnvelope(slot, record.payload, {
    clone: false,
  });
  if (parsed.kind !== "ready" || parsed.envelope.revision !== record.revision)
    return null;
  if (!isStrictStoryStateDelta(parsed.envelope.state, Number.MAX_SAFE_INTEGER))
    return null;
  return {
    slot: parsed.envelope.slot,
    revision: parsed.envelope.revision,
    savedAt: parsed.envelope.savedAt,
    chapterLabel: storyChapterLabel(parsed.envelope.state),
  };
}

function isValidPersistedEnvelope(
  slot: StorySlotKey,
  record: UserRecord,
): boolean {
  const parsed = parseStoredStoryEnvelope(slot, record.payload, {
    clone: false,
  });
  return (
    parsed.kind === "ready" && parsed.envelope.revision === record.revision
  );
}

function writeFailure(error: StorageFailure): StorySaveWriteResult {
  return {
    kind: "failed",
    reason:
      error.code === "STORAGE_QUOTA_EXCEEDED"
        ? "quota"
        : error.code === "STORAGE_UNAVAILABLE" ||
            error.code === "SQLITE_UNAVAILABLE" ||
            error.code === "USER_DATA_INVALID"
          ? "unavailable"
          : "unknown",
  };
}

function storageError(error: StorageFailure): Error {
  return new Error(error.code, { cause: error });
}
