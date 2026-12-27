import { userWriteLifecycle } from "../storage/index.ts";
import type {
  StorageFailure,
  StorageResult,
  UserDataStore,
  UserMutation,
  UserRecord,
} from "../storage/index.ts";
import type {
  DeckAutosaveRecord,
  DeckCardLists,
  DeckHistory,
  DeckId,
  DeckRecord,
  StoredDeck,
} from "./deck-contracts.ts";
import { deckId } from "./deck-contracts.ts";
import { isDeckAutosaveRecord, isStoredDeck } from "./contracts/index.ts";
import { isStoredDeckWithValidDeck } from "./contracts/stored-deck-validation.ts";
import type { DeckRepository } from "./deck-repository.ts";
import {
  DeckRevisionConflictError,
  DeckStorageError,
} from "./deck-storage-errors.ts";
import { MAXIMUM_DECK_UPDATES } from "./deck-history.ts";
import { MAXIMUM_DECK_AUTOSAVES } from "./deck-autosave.ts";

const LAST_OPENED_KEY = "lastOpened";
const DEFAULT_DECK_KEY = "defaultDeck";

// Share the whole read/write operation across repositories using this store.
const mutationTails = new WeakMap<UserDataStore, Promise<void>>();

interface PendingAutosaveBatch {
  readonly saved: DeckAutosaveRecord;
  claimed: boolean;
  readonly settled: PromiseWithResolvers<void>;
}

// Coalesce an unstarted appendAutosave followed synchronously by save() into one store commit.
const pendingAutosaves = new WeakMap<UserDataStore, PendingAutosaveBatch>();

export function createSqliteDeckRepository(
  store: UserDataStore,
): DeckRepository {
  return {
    async list() {
      let decks: DeckRecord[];
      if (store.listUserProjected) {
        const projected = requireResult(
          "Unable to list decks",
          await store.listUserProjected("decks", (record) => {
            const deck = tryStoredDeckSummary(record);
            return deck === null ? null : cloneDeckRecord(deck);
          }),
        );
        decks = [];
        for (let i = 0; i < projected.length; i += 1) {
          const item = projected[i];
          if (item === null || item === undefined)
            throw new DeckStorageError("Stored deck record is invalid");
          decks.push(item);
        }
      } else {
        const records = requireResult(
          "Unable to list decks",
          await store.listUser("decks"),
        );
        decks = records.map((record) => {
          const deck = tryStoredDeckSummary(record);
          if (deck === null)
            throw new DeckStorageError("Stored deck record is invalid");
          return Object.freeze(deck);
        });
      }
      return Object.freeze(
        decks.sort((left, right) =>
          right.updatedAt < left.updatedAt
            ? -1
            : right.updatedAt > left.updatedAt
              ? 1
              : 0,
        ),
      );
    },

    async load(id) {
      const record = requireResult(
        "Unable to load deck",
        await store.readUser("decks", id),
      );
      return record === null ? null : storedDeck(record);
    },

    create(deck, history) {
      return create(deck, history, false);
    },

    createAndOpen(deck, history) {
      return create(deck, history, true);
    },

    async save(expectedRevision, deck, history) {
      const deckSnapshot = snapshot(deck);
      const historySnapshot = snapshot(history);
      let claimedAutosave: PendingAutosaveBatch | null = null;
      return userWriteLifecycle(store).run(() => {
        const pending = pendingAutosaves.get(store);
        if (pending !== undefined && !pending.claimed) {
          pending.claimed = true;
          pendingAutosaves.delete(store);
          claimedAutosave = pending;
        }
        return enqueueDeckMutation(store, async () => {
          try {
            const current = requireResult(
              "Unable to save deck",
              await readDeckSummary(store, deckSnapshot.id),
            );
            if (current === null || current.revision !== expectedRevision) {
              if (claimedAutosave !== null) {
                const batch = claimedAutosave;
                claimedAutosave = null;
                await settleStandaloneAutosave(store, batch);
              }
              throw new DeckRevisionConflictError(current?.revision ?? null);
            }
            const next = prepareStoredDeck(
              {
                ...deckSnapshot,
                revision: expectedRevision + 1,
                updatedAt: latestTimestamp(current.updatedAt, new Date()),
              },
              historySnapshot,
            );
            const deckMutation: UserMutation = {
              kind: "put",
              namespace: "decks",
              key: deckSnapshot.id,
              expectedRevision,
              payload: next,
            };
            if (claimedAutosave === null) {
              return await commitDeckOnly(store, deckMutation, deckSnapshot.id);
            }
            const batch = claimedAutosave;
            claimedAutosave = null;
            let autosaveMutations: readonly UserMutation[];
            try {
              autosaveMutations = await buildAutosaveMutations(
                store,
                batch.saved,
              );
            } catch (autosaveError) {
              batch.settled.reject(autosaveError);
              return await commitDeckOnly(store, deckMutation, deckSnapshot.id);
            }
            const combined = await store.writeUser([
              deckMutation,
              ...autosaveMutations,
            ]);
            if (combined.kind === "ok") {
              batch.settled.resolve();
              return storedDeck(
                requireReturned(combined.value, "decks", deckSnapshot.id),
              );
            }
            // Isolate autosave failures from deck saves: retry deck alone and settle autosave independently.
            if (combined.error.code === "STORAGE_CONFLICT") {
              try {
                const savedDeck = await commitDeckOnly(
                  store,
                  deckMutation,
                  deckSnapshot.id,
                );
                await settleStandaloneAutosave(store, batch);
                return savedDeck;
              } catch (deckError) {
                await settleStandaloneAutosave(store, batch);
                throw deckError;
              }
            }
            if (
              combined.error.code === "STORAGE_QUOTA_EXCEEDED" ||
              combined.error.code === "USER_DATA_TOO_LARGE"
            ) {
              batch.settled.reject(
                storageError(
                  "Unable to append an autosave entry",
                  combined.error,
                ),
              );
              return await commitDeckOnly(store, deckMutation, deckSnapshot.id);
            }
            batch.settled.reject(
              storageError(
                "Unable to append an autosave entry",
                combined.error,
              ),
            );
            throw storageError("Unable to save deck", combined.error);
          } catch (error) {
            if (claimedAutosave !== null) {
              const batch = claimedAutosave;
              claimedAutosave = null;
              await settleStandaloneAutosave(store, batch);
            }
            throw error;
          }
        });
      });
    },

    async delete(id, expectedRevision) {
      return serializeDeckMutation(store, async () => {
        const current = requireResult(
          "Unable to delete deck",
          await store.readUser("decks", id),
        );
        if (current !== null && current.revision !== expectedRevision)
          throw new DeckRevisionConflictError(current.revision);
        const pointers = await Promise.all([
          readMeta(store, LAST_OPENED_KEY, "Unable to delete deck"),
          readMeta(store, DEFAULT_DECK_KEY, "Unable to delete deck"),
        ]);
        const mutations: UserMutation[] =
          current === null
            ? []
            : [
                {
                  kind: "delete",
                  namespace: "decks",
                  key: id,
                  expectedRevision,
                },
              ];
        for (const pointer of pointers)
          if (pointer !== null && pointer.payload === id)
            mutations.push({
              kind: "delete",
              namespace: "deck-meta",
              key: pointer.key,
              expectedRevision: pointer.revision,
            });
        if (mutations.length === 0) return;
        const result = await store.writeUser(mutations);
        if (result.kind === "failed") {
          if (result.error.code === "STORAGE_CONFLICT")
            throw new DeckRevisionConflictError(
              await currentDeckRevision(store, id),
            );
          throw storageError("Unable to delete deck", result.error);
        }
      });
    },

    async getLastOpened() {
      return await readPointer(store, LAST_OPENED_KEY, false);
    },

    async setLastOpened(id) {
      return serializeDeckMutation(store, () =>
        writePointer(store, LAST_OPENED_KEY, id, "last-opened"),
      );
    },

    async clearLastOpened(expectedId) {
      return serializeDeckMutation(store, async () => {
        const current = await readMeta(
          store,
          LAST_OPENED_KEY,
          "Unable to clear last-opened deck",
        );
        if (
          current === null ||
          (expectedId !== undefined && current.payload !== expectedId)
        )
          return;
        const result = await store.writeUser([
          {
            kind: "delete",
            namespace: "deck-meta",
            key: LAST_OPENED_KEY,
            expectedRevision: current.revision,
          },
        ]);
        requireResult("Unable to clear last-opened deck", result);
      });
    },

    async getDefaultDeck() {
      return await readPointer(store, DEFAULT_DECK_KEY, true);
    },

    async setDefaultDeck(id) {
      return serializeDeckMutation(store, async () => {
        if (id === null) {
          const current = await readMeta(
            store,
            DEFAULT_DECK_KEY,
            "Unable to save the default deck",
          );
          if (current === null) return;
          requireResult(
            "Unable to save the default deck",
            await store.writeUser([
              {
                kind: "delete",
                namespace: "deck-meta",
                key: DEFAULT_DECK_KEY,
                expectedRevision: current.revision,
              },
            ]),
          );
          return;
        }
        await writePointer(store, DEFAULT_DECK_KEY, id, "default");
      });
    },

    appendAutosave(record) {
      const saved = validateAutosave(snapshot(record));
      return userWriteLifecycle(store).run(() => {
        const entry: PendingAutosaveBatch = {
          saved,
          claimed: false,
          settled: Promise.withResolvers<void>(),
        };
        const existingPending = pendingAutosaves.get(store);
        if (existingPending === undefined) {
          pendingAutosaves.set(store, entry);
        }
        return enqueueDeckMutation(store, async () => {
          if (entry.claimed) return;
          if (pendingAutosaves.get(store) === entry) {
            pendingAutosaves.delete(store);
          }
          await runStandaloneAutosave(store, saved);
        }).then(() => (entry.claimed ? entry.settled.promise : undefined));
      });
    },

    async listAutosaves() {
      const records = requireResult(
        "Unable to list autosave entries",
        await store.listUser("deck-autosaves"),
      );
      return Object.freeze(
        records
          .map(autosaveRecord)
          .sort(
            (left, right) =>
              right.createdAt.localeCompare(left.createdAt) ||
              right.id.localeCompare(left.id),
          ),
      );
    },
  };

  async function create(
    inputDeck: DeckRecord,
    inputHistory: DeckHistory,
    open: boolean,
  ): Promise<StoredDeck> {
    const next = prepareStoredDeck(
      {
        ...snapshot(inputDeck),
        revision: 1,
        updatedAt: latestTimestamp(inputDeck.createdAt, new Date()),
      },
      snapshot(inputHistory),
    );
    return serializeDeckMutation(store, async () => {
      const existing = requireResult(
        "Unable to create deck",
        await store.readUser("decks", next.deck.id),
      );
      if (existing !== null)
        throw new DeckRevisionConflictError(existing.revision);
      const mutations: UserMutation[] = [
        {
          kind: "put",
          namespace: "decks",
          key: next.deck.id,
          expectedRevision: null,
          payload: next,
        },
      ];
      if (open) {
        const pointer = await readMeta(
          store,
          LAST_OPENED_KEY,
          "Unable to create deck",
        );
        mutations.push({
          kind: "put",
          namespace: "deck-meta",
          key: LAST_OPENED_KEY,
          expectedRevision: pointer?.revision ?? null,
          payload: next.deck.id,
        });
      }
      const result = await store.writeUser(mutations);
      if (result.kind === "failed") {
        if (result.error.code === "STORAGE_CONFLICT")
          throw new DeckRevisionConflictError(
            await currentDeckRevision(store, next.deck.id),
          );
        throw storageError("Unable to create deck", result.error);
      }
      return storedDeck(requireReturned(result.value, "decks", next.deck.id));
    });
  }
}

async function readPointer(
  store: UserDataStore,
  key: typeof LAST_OPENED_KEY | typeof DEFAULT_DECK_KEY,
  validateDeck: boolean,
): Promise<DeckId | null> {
  const message =
    key === LAST_OPENED_KEY
      ? "Unable to read last-opened deck"
      : "Unable to read the default deck";
  const pointer = await readMeta(store, key, message);
  if (pointer === null || pointer.payload === null) return null;
  const id = deckId(pointer.payload);
  if (!validateDeck) return id;
  const deck = requireResult(message, await store.readUser("decks", id));
  return deck === null ? null : id;
}

async function writePointer(
  store: UserDataStore,
  key: typeof LAST_OPENED_KEY | typeof DEFAULT_DECK_KEY,
  id: DeckId,
  label: "last-opened" | "default",
): Promise<void> {
  const message =
    label === "last-opened"
      ? "Unable to save last-opened deck"
      : "Unable to save the default deck";
  if (requireResult(message, await store.readUser("decks", id)) === null)
    throw new DeckStorageError(
      `Cannot ${label === "default" ? "default" : "open"} a missing deck`,
    );
  const current = await readMeta(store, key, message);
  requireResult(
    message,
    await store.writeUser([
      {
        kind: "put",
        namespace: "deck-meta",
        key,
        expectedRevision: current?.revision ?? null,
        payload: id,
      },
    ]),
  );
}

async function readMeta(
  store: UserDataStore,
  key: typeof LAST_OPENED_KEY | typeof DEFAULT_DECK_KEY,
  message: string,
): Promise<(UserRecord & { readonly payload: string | null }) | null> {
  const record = requireResult(message, await store.readUser("deck-meta", key));
  if (
    record !== null &&
    !(record.payload === null || typeof record.payload === "string")
  )
    throw new DeckStorageError(message);
  return record as UserRecord & { readonly payload: string | null };
}

function storedDeck(record: UserRecord): StoredDeck {
  if (
    !isStoredDeck(record.payload) ||
    record.payload.deck.revision !== record.revision
  )
    throw new DeckStorageError("Stored deck record is invalid");
  validateStoredDeck(record.payload.deck, record.payload.history);
  return Object.freeze({
    deck: Object.freeze(record.payload.deck),
    history: Object.freeze(record.payload.history),
  });
}

function tryStoredDeckSummary(record: UserRecord): DeckRecord | null {
  if (
    !isStoredDeckWithValidDeck(record.payload) ||
    record.payload.deck.revision !== record.revision
  )
    return null;
  if (!isValidDeckRecord(record.payload.deck)) return null;
  return record.payload.deck;
}

function cloneDeckRecord(deck: DeckRecord): DeckRecord {
  return Object.freeze({
    schemaVersion: deck.schemaVersion,
    id: deck.id,
    revision: deck.revision,
    name: deck.name,
    createdAt: deck.createdAt,
    updatedAt: deck.updatedAt,
    validation: Object.freeze({
      status: deck.validation.status,
      issues: Object.freeze(
        deck.validation.issues.map((issue) => Object.freeze({ ...issue })),
      ),
      rulesetRevision: deck.validation.rulesetRevision,
    }),
    importedNeedsReview: deck.importedNeedsReview,
    illustrationCardCode: deck.illustrationCardCode,
    main: Object.freeze([...deck.main]),
    extra: Object.freeze([...deck.extra]),
    side: Object.freeze([...deck.side]),
  });
}

function prepareStoredDeck(deck: DeckRecord, history: DeckHistory): StoredDeck {
  const value = { deck, history };
  if (!isStoredDeck(value))
    throw new DeckStorageError("Stored deck record is invalid");
  validateStoredDeck(deck, history);
  return Object.freeze({
    deck: Object.freeze(deck),
    history: Object.freeze(history),
  });
}

function isValidDeckRecord(deck: DeckRecord): boolean {
  return !(
    deck.schemaVersion !== 1 ||
    !validKey(deck.id) ||
    !Number.isSafeInteger(deck.revision) ||
    deck.revision < 1 ||
    typeof deck.name !== "string" ||
    deck.name.trim().length === 0 ||
    deck.name.length > 120 ||
    !validTimestamp(deck.createdAt) ||
    !validTimestamp(deck.updatedAt) ||
    Date.parse(deck.createdAt) > Date.parse(deck.updatedAt) ||
    !validCardLists(deck) ||
    !validKey(deck.validation.rulesetRevision) ||
    !deck.validation.issues.every(
      (issue) => validKey(issue.id) && typeof issue.message === "string",
    ) ||
    typeof deck.importedNeedsReview !== "boolean" ||
    !validOptionalCardCode(deck.illustrationCardCode)
  );
}

function validateStoredDeck(deck: DeckRecord, history: DeckHistory): void {
  if (!isValidDeckRecord(deck))
    throw new DeckStorageError("Stored deck record is invalid");
  const totalUpdates = history.undo.length + history.redo.length;
  if (
    totalUpdates > MAXIMUM_DECK_UPDATES ||
    !Number.isSafeInteger(history.nextSequence) ||
    history.nextSequence < 1
  )
    throw new DeckStorageError("Stored deck history is invalid");
  const seenSequences = new Set<number>();
  for (const list of [history.undo, history.redo]) {
    for (let i = 0; i < list.length; i += 1) {
      const update = list[i]!;
      if (
        seenSequences.has(update.sequence) ||
        update.deckId !== deck.id ||
        !validKey(update.id) ||
        !Number.isSafeInteger(update.sequence) ||
        update.sequence < 1 ||
        update.sequence >= history.nextSequence ||
        !validTimestamp(update.createdAt) ||
        !validCardLists(update.before) ||
        !validCardLists(update.after) ||
        typeof update.beforeImportedNeedsReview !== "boolean" ||
        typeof update.afterImportedNeedsReview !== "boolean" ||
        !validOptionalCardCode(update.beforeIllustrationCardCode) ||
        !validOptionalCardCode(update.afterIllustrationCardCode)
      )
        throw new DeckStorageError("Stored deck history is invalid");
      seenSequences.add(update.sequence);
    }
  }
  const ordered = (values: readonly { readonly sequence: number }[]) => {
    for (let i = 1; i < values.length; i += 1)
      if (values[i - 1]!.sequence >= values[i]!.sequence) return false;
    return true;
  };
  const continuous = (values: DeckHistory["undo"]) => {
    for (let i = 0; i + 1 < values.length; i += 1) {
      const update = values[i]!;
      const nextUpdate = values[i + 1]!;
      if (
        !sameSnapshot(
          update.after,
          update.afterImportedNeedsReview,
          update.afterIllustrationCardCode,
          nextUpdate.before,
          nextUpdate.beforeImportedNeedsReview,
          nextUpdate.beforeIllustrationCardCode,
        )
      )
        return false;
    }
    return true;
  };
  const current = history.undo.at(-1);
  const next = history.redo[0];
  if (
    !ordered(history.undo) ||
    !ordered(history.redo) ||
    !continuous(history.undo) ||
    !continuous(history.redo) ||
    (current !== undefined &&
      !sameSnapshot(
        current.after,
        current.afterImportedNeedsReview,
        current.afterIllustrationCardCode,
        deck,
        deck.importedNeedsReview,
        deck.illustrationCardCode,
      )) ||
    (current === undefined &&
      next !== undefined &&
      !sameSnapshot(
        next.before,
        next.beforeImportedNeedsReview,
        next.beforeIllustrationCardCode,
        deck,
        deck.importedNeedsReview,
        deck.illustrationCardCode,
      ))
  )
    throw new DeckStorageError("Stored deck history is inconsistent");
}

function sameZone(a: readonly number[], b: readonly number[]): boolean {
  const len = a.length;
  if (len !== b.length) return false;
  let firstDiff = -1;
  for (let i = 0; i < len; i += 1) {
    if (a[i] !== b[i]) {
      firstDiff = i;
      break;
    }
  }
  if (firstDiff === -1) return true;
  const counts = new Map<number, number>();
  for (let i = firstDiff; i < len; i += 1) {
    const code = a[i]!;
    counts.set(code, (counts.get(code) ?? 0) + 1);
  }
  for (let i = firstDiff; i < len; i += 1) {
    const code = b[i]!;
    const remaining = counts.get(code);
    if (remaining === undefined) return false;
    if (remaining === 1) counts.delete(code);
    else counts.set(code, remaining - 1);
  }
  return counts.size === 0;
}

function sameSnapshot(
  left: DeckCardLists,
  leftImported: boolean,
  leftIllustration: number | null,
  right: DeckCardLists,
  rightImported: boolean,
  rightIllustration: number | null,
): boolean {
  return (
    leftImported === rightImported &&
    leftIllustration === rightIllustration &&
    sameZone(left.main, right.main) &&
    sameZone(left.extra, right.extra) &&
    sameZone(left.side, right.side)
  );
}

function autosaveRecord(record: UserRecord): DeckAutosaveRecord {
  return validateAutosave(record.payload);
}

function validateAutosave(value: unknown): DeckAutosaveRecord {
  if (
    !isDeckAutosaveRecord(value) ||
    !validKey(value.id) ||
    !validKey(value.deckId) ||
    typeof value.deckName !== "string" ||
    !validTimestamp(value.createdAt) ||
    !validCardLists(value)
  )
    throw new DeckStorageError("Stored autosave entry is invalid");
  return Object.freeze(value);
}

function validCardLists(value: DeckCardLists): boolean {
  return (
    validCardArray(value.main) &&
    validCardArray(value.extra) &&
    validCardArray(value.side)
  );
}
function validCardArray(cards: readonly number[]): boolean {
  if (!Array.isArray(cards)) return false;
  for (let i = 0; i < cards.length; i += 1)
    if (!validCardCode(cards[i]!)) return false;
  return true;
}
function validCardCode(value: number): boolean {
  return Number.isSafeInteger(value) && value > 0;
}
function validOptionalCardCode(value: number | null | undefined): boolean {
  return value === null || (value !== undefined && validCardCode(value));
}
function validTimestamp(value: string): boolean {
  return typeof value === "string" && Number.isFinite(Date.parse(value));
}
function validKey(value: string): boolean {
  return (
    typeof value === "string" &&
    value.trim().length > 0 &&
    value.length <= 512 &&
    !value.includes("\0")
  );
}
function latestTimestamp(createdAt: string, now: Date): string {
  return new Date(Math.max(Date.parse(createdAt), now.getTime())).toISOString();
}
function snapshot<T>(value: T): T {
  try {
    return structuredClone(value);
  } catch (error) {
    throw new DeckStorageError("Stored deck record is invalid", {
      cause: error,
    });
  }
}
function requireReturned(
  records: readonly UserRecord[],
  namespace: UserRecord["namespace"],
  key: string,
): UserRecord {
  const record = records.find(
    (item) => item.namespace === namespace && item.key === key,
  );
  if (record === undefined)
    throw new DeckStorageError("Storage returned no written deck");
  return record;
}
function requireResult<T>(message: string, result: StorageResult<T>): T {
  if (result.kind === "failed") throw storageError(message, result.error);
  return result.value;
}
function storageError(
  message: string,
  cause: StorageFailure,
): DeckStorageError {
  return new DeckStorageError(message, { cause });
}
async function readDeckSummary(
  store: UserDataStore,
  id: DeckId,
): Promise<
  StorageResult<{
    readonly revision: number;
    readonly updatedAt: string;
  } | null>
> {
  if (store.readUserProjected) {
    const result = await store.readUserProjected("decks", id, (record) => {
      if (record === null) return null;
      const deck = tryStoredDeckSummary(record);
      if (deck === null) return "invalid" as const;
      return { revision: record.revision, updatedAt: deck.updatedAt };
    });
    if (result.kind === "failed") return result;
    if (result.value === "invalid")
      throw new DeckStorageError("Stored deck record is invalid");
    return result as StorageResult<{
      readonly revision: number;
      readonly updatedAt: string;
    } | null>;
  }
  const result = await store.readUser("decks", id);
  if (result.kind === "failed") return result;
  if (result.value === null) return { kind: "ok", value: null };
  const currentDeck = storedDeck(result.value).deck;
  return {
    kind: "ok",
    value: {
      revision: result.value.revision,
      updatedAt: currentDeck.updatedAt,
    },
  };
}

async function commitDeckOnly(
  store: UserDataStore,
  deckMutation: UserMutation,
  id: DeckId,
): Promise<StoredDeck> {
  const result = await store.writeUser([deckMutation]);
  if (result.kind === "failed") {
    if (result.error.code === "STORAGE_CONFLICT")
      throw new DeckRevisionConflictError(await currentDeckRevision(store, id));
    throw storageError("Unable to save deck", result.error);
  }
  return storedDeck(requireReturned(result.value, "decks", id));
}

async function buildAutosaveMutations(
  store: UserDataStore,
  saved: DeckAutosaveRecord,
): Promise<readonly UserMutation[]> {
  let existingEntries: {
    readonly key: string;
    readonly revision: number;
    readonly createdAt: string;
  }[];
  if (store.listUserProjected) {
    const projected = requireResult(
      "Unable to append an autosave entry",
      await store.listUserProjected("deck-autosaves", (item) => {
        if (
          !isDeckAutosaveRecord(item.payload) ||
          !validKey(item.payload.id) ||
          !validKey(item.payload.deckId) ||
          typeof item.payload.deckName !== "string" ||
          !validTimestamp(item.payload.createdAt) ||
          !validCardLists(item.payload)
        )
          return null;
        return {
          key: item.key,
          revision: item.revision,
          createdAt: item.payload.createdAt,
        };
      }),
    );
    existingEntries = [];
    for (let i = 0; i < projected.length; i += 1) {
      const entry = projected[i];
      if (entry === null || entry === undefined)
        throw new DeckStorageError("Stored autosave entry is invalid");
      existingEntries.push(entry);
    }
  } else {
    const existing = requireResult(
      "Unable to append an autosave entry",
      await store.listUser("deck-autosaves"),
    );
    existingEntries = existing.map((item) => ({
      key: item.key,
      revision: item.revision,
      createdAt: autosaveRecord(item).createdAt,
    }));
  }
  const duplicate = existingEntries.find((item) => item.key === saved.id);
  if (duplicate !== undefined)
    throw new DeckStorageError("Unable to append an autosave entry");
  const ordered = [
    ...existingEntries,
    { key: saved.id, revision: 0, createdAt: saved.createdAt },
  ].sort(
    (left, right) =>
      left.createdAt.localeCompare(right.createdAt) ||
      left.key.localeCompare(right.key),
  );
  return [
    {
      kind: "put",
      namespace: "deck-autosaves",
      key: saved.id,
      expectedRevision: null,
      payload: saved,
    },
    ...ordered
      .slice(0, Math.max(0, ordered.length - MAXIMUM_DECK_AUTOSAVES))
      .filter((item) => item.key !== saved.id)
      .map((item): UserMutation => ({
        kind: "delete",
        namespace: "deck-autosaves",
        key: item.key,
        expectedRevision: item.revision,
      })),
  ];
}

async function runStandaloneAutosave(
  store: UserDataStore,
  saved: DeckAutosaveRecord,
): Promise<void> {
  const mutations = await buildAutosaveMutations(store, saved);
  requireResult(
    "Unable to append an autosave entry",
    await store.writeUser(mutations),
  );
}

async function settleStandaloneAutosave(
  store: UserDataStore,
  batch: PendingAutosaveBatch,
): Promise<void> {
  try {
    await runStandaloneAutosave(store, batch.saved);
    batch.settled.resolve();
  } catch (error) {
    batch.settled.reject(error);
  }
}

async function currentDeckRevision(
  store: UserDataStore,
  id: DeckId,
): Promise<number | null> {
  const current = await store.readUser("decks", id);
  return current.kind === "ok" ? (current.value?.revision ?? null) : null;
}
function enqueueDeckMutation<T>(
  store: UserDataStore,
  operation: () => Promise<T>,
): Promise<T> {
  const previous = mutationTails.get(store) ?? Promise.resolve();
  const result = previous.then(operation, operation);
  mutationTails.set(
    store,
    result.then(
      () => undefined,
      () => undefined,
    ),
  );
  return result;
}
function serializeDeckMutation<T>(
  store: UserDataStore,
  operation: () => Promise<T>,
): Promise<T> {
  return userWriteLifecycle(store).run(() =>
    enqueueDeckMutation(store, operation),
  );
}
