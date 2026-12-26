import type { StorageCode, StorageResult } from "../contracts/package.ts";
import type {
  BackupPreview,
  RestoreUserDataResult,
  RestoreOutcomeUnknown,
  UserDataStore,
  UserMutation,
  UserNamespace,
  UserRecord,
} from "../contracts/user-data.ts";
import {
  utf8ByteLengthExceeds,
  validateUserRecordPayloadSerialized,
} from "../schema/user-record-validation.ts";
import {
  emptyUserDocument,
  isUserNamespace,
  parseUserDocumentWithCache,
  payloadRevisionMatches,
  safeRevision,
  serializeUserRecordFromPayload,
  USER_DATA_MAX_BYTES,
  USER_NAMESPACES,
  userRecordIdentity,
  validUserKey,
  type UserDocument,
} from "./user-document.ts";

export interface UserJsonBackend {
  read(): Promise<string | null>;
  write(
    source: string,
    expected: string | null,
    expectedRevision?: number,
  ): Promise<StorageResult<void>>;
  close?(): Promise<void>;
}

/** Initialized once; mutations and reads use the live document, writes retain exact bytes. */
export class JsonUserDataStore implements UserDataStore {
  readonly #backend: UserJsonBackend;
  #closed = false;
  #uncertain = false;
  #initializationError: unknown;
  #state: StorageResult<{
    source: string | null;
    document: UserDocument;
  }> | null = null;
  readonly #records = new Map<string, UserRecord>();
  readonly #namespaces = new Map<UserNamespace, readonly UserRecord[]>();
  #serializedRecords = new Map<string, string>();
  #persistedRevision = 0;
  #pending: {
    source: string;
    expected: string | null;
    expectedRevision: number;
  } | null = null;
  #tail: Promise<void> = Promise.resolve();
  #backup: {
    token: string;
    revision: number;
    document: UserDocument;
    serializedRecords: Map<string, string>;
  } | null = null;

  constructor(backend: UserJsonBackend) {
    this.#backend = backend;
  }
  get initializationError(): unknown {
    return this.#initializationError;
  }

  initialize(): Promise<StorageResult<void>> {
    return this.#run(async () => {
      const result = await this.#read();
      return result.kind === "failed" ? result : ok(undefined);
    });
  }

  get persistence() {
    return Object.freeze({
      acceptedRevision:
        this.#state?.kind === "ok" ? this.#state.value.document.revision : 0,
      persistedRevision: this.#persistedRevision,
      dirty: this.#pending !== null,
      uncertain: this.#uncertain,
    });
  }

  flush(): Promise<StorageResult<void>> {
    return this.#run(() => this.#flush());
  }

  async #flush(): Promise<StorageResult<void>> {
    if (!this.#pending) return ok(undefined);
    const pending = this.#pending;
    const result = await this.#backend.write(
      pending.source,
      pending.expected,
      pending.expectedRevision,
    );
    if (result.kind === "ok") {
      this.#pending = null;
      this.#persistedRevision =
        this.#state?.kind === "ok"
          ? this.#state.value.document.revision
          : this.#persistedRevision;
    }
    return result;
  }

  readUser(
    namespace: UserNamespace,
    key: string,
  ): Promise<StorageResult<UserRecord | null>> {
    return this.#run(async () => {
      if (!isUserNamespace(namespace) || !validUserKey(key))
        return fail("USER_DATA_INVALID");
      const state = await this.#read();
      return state.kind === "failed"
        ? state
        : ok(
            structuredClone(
              this.#records.get(userRecordIdentity(namespace, key)) ?? null,
            ),
          );
    });
  }

  readUserProjected<T>(
    namespace: UserNamespace,
    key: string,
    project: (record: UserRecord | null) => T,
  ): Promise<StorageResult<T>> {
    return this.#run(async () => {
      if (!isUserNamespace(namespace) || !validUserKey(key))
        return fail("USER_DATA_INVALID");
      const state = await this.#read();
      return state.kind === "failed"
        ? state
        : ok(
            project(
              this.#records.get(userRecordIdentity(namespace, key)) ?? null,
            ),
          );
    });
  }

  listUser(
    namespace: UserNamespace,
  ): Promise<StorageResult<readonly UserRecord[]>> {
    return this.#run(async () => {
      if (!isUserNamespace(namespace)) return fail("USER_DATA_INVALID");
      const state = await this.#read();
      return state.kind === "failed"
        ? state
        : ok(structuredClone(this.#namespaces.get(namespace) ?? []));
    });
  }

  listUserProjected<T>(
    namespace: UserNamespace,
    project: (record: UserRecord) => T,
  ): Promise<StorageResult<readonly T[]>> {
    return this.#run(async () => {
      if (!isUserNamespace(namespace)) return fail("USER_DATA_INVALID");
      const state = await this.#read();
      if (state.kind === "failed") return state;
      const rows = this.#namespaces.get(namespace) ?? [];
      const projected: T[] = new Array(rows.length);
      for (let i = 0; i < rows.length; i += 1) {
        projected[i] = project(rows[i]!);
      }
      return ok(projected);
    });
  }

  writeUser(
    mutations: readonly UserMutation[],
  ): Promise<StorageResult<readonly UserRecord[]>> {
    // Capture input before queued work so caller mutation cannot change a pending save.
    let captured: readonly UserMutation[];
    try {
      captured = structuredClone(mutations);
    } catch {
      return Promise.resolve(fail("USER_DATA_INVALID"));
    }
    return this.#run(async () => {
      if (!Array.isArray(captured)) return fail("USER_DATA_INVALID");
      const pending = await this.#flush();
      if (pending.kind === "failed") return pending;
      const state = await this.#read();
      if (state.kind === "failed") return state;
      if (captured.length === 0) return ok([]);
      const records = new Map(this.#records);
      const serializedDelta = new Map<string, string | null>();
      const changed: UserRecord[] = [];
      const seen = new Set<string>();
      for (const mutation of captured) {
        if (
          !mutation ||
          !isUserNamespace(mutation.namespace) ||
          !validUserKey(mutation.key)
        )
          return fail("USER_DATA_INVALID");
        const identity = userRecordIdentity(mutation.namespace, mutation.key);
        if (seen.has(identity)) return fail("USER_DATA_INVALID");
        seen.add(identity);
        const previous = records.get(identity);
        if (
          mutation.expectedRevision !== null &&
          (!safeRevision(mutation.expectedRevision) ||
            mutation.expectedRevision === 0)
        )
          return fail("USER_DATA_INVALID");
        if ((previous?.revision ?? null) !== mutation.expectedRevision)
          return fail("STORAGE_CONFLICT");
        if (mutation.kind === "delete") {
          if (!previous) return fail("STORAGE_CONFLICT");
          records.delete(identity);
          serializedDelta.set(identity, null);
        } else if (mutation.kind === "put") {
          const revision = (previous?.revision ?? 0) + 1;
          if (!safeRevision(revision)) return fail("USER_DATA_INVALID");
          const validated = validateUserRecordPayloadSerialized(
            mutation.namespace,
            mutation.key,
            mutation.payload,
          );
          if (validated.kind === "failed") return validated;
          if (
            !payloadRevisionMatches(
              mutation.namespace,
              mutation.payload,
              revision,
            )
          )
            return fail("USER_DATA_INVALID");
          const serializedRecord = serializeUserRecordFromPayload(
            mutation.namespace,
            mutation.key,
            revision,
            validated.value.serialized,
          );
          // Parse only the mutated record to preserve JSON normalization and isolate store state.
          const storedRecord = JSON.parse(serializedRecord) as UserRecord;
          records.set(identity, storedRecord);
          serializedDelta.set(identity, serializedRecord);
          changed.push({
            namespace: mutation.namespace,
            key: mutation.key,
            revision,
            payload: mutation.payload,
          });
        } else return fail("USER_DATA_INVALID");
      }
      const revision = state.value.document.revision + 1;
      if (!safeRevision(revision)) return fail("USER_DATA_INVALID");
      const committed = await this.#commit(
        { ...state.value.document, revision, records: [...records.values()] },
        state.value.source,
        state.value.document.revision,
        serializedDelta,
        true,
      );
      return committed.kind === "failed" ? committed : ok(changed);
    });
  }

  exportUserData(): Promise<StorageResult<Blob>> {
    return this.#run(async () => {
      const state = await this.#read();
      if (state.kind === "failed") return state;
      const source = this.#assembleSource(state.value.document);
      return ok(
        new File([source], "user-data.json", {
          type: "application/json",
        }),
      );
    });
  }

  inspectUserDataBackup(file: File): Promise<StorageResult<BackupPreview>> {
    return this.#run(async () => {
      this.#backup = null;
      if (file.size > USER_DATA_MAX_BYTES) return fail("USER_DATA_TOO_LARGE");
      const bytes = await file.arrayBuffer();
      let source: string;
      try {
        source = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
      } catch {
        return fail("USER_DATA_INVALID");
      }
      const parsed = parseUserDocumentWithCache(source);
      if (parsed.kind === "failed") return parsed;
      const live = await this.#read();
      if (live.kind === "failed") return live;
      const counts = Object.fromEntries(
        USER_NAMESPACES.map((namespace) => [namespace, 0]),
      ) as Record<UserNamespace, number>;
      for (const record of parsed.value.document.records)
        counts[record.namespace] += 1;
      const token = crypto.randomUUID();
      this.#backup = {
        token,
        revision: live.value.document.revision,
        document: parsed.value.document,
        serializedRecords: parsed.value.serializedRecords,
      };
      return ok({
        token,
        currentRevision: live.value.document.revision,
        counts,
      });
    });
  }

  restoreUserData(
    token: string,
    expectedRevision: number,
    confirmed: true,
  ): Promise<RestoreUserDataResult> {
    return this.#run(async () => {
      const staged = this.#backup;
      this.#backup = null;
      if (confirmed !== true) return fail("RESTORE_CONFIRMATION_REQUIRED");
      if (
        !staged ||
        staged.token !== token ||
        staged.revision !== expectedRevision ||
        !safeRevision(expectedRevision)
      )
        return fail("STORAGE_CONFLICT");
      const live = await this.#read();
      if (live.kind === "failed") return live;
      if (live.value.document.revision !== expectedRevision)
        return fail("STORAGE_CONFLICT");
      const revision = expectedRevision + 1;
      if (!safeRevision(revision)) return fail("USER_DATA_INVALID");
      const result = await this.#commitRestore(
        { ...staged.document, revision },
        staged.serializedRecords,
        live.value.source,
        live.value.document.revision,
      );
      return result.kind === "failed" ? result : ok({ revision });
    }, true);
  }

  async close(): Promise<void> {
    // Stop admission immediately, then drain work already accepted.
    this.#closed = true;
    await this.#tail;
    if (this.#uncertain) {
      this.#backup = null;
      await this.#backend.close?.();
      return;
    }
    try {
      const flushed = await this.#flush();
      if (flushed.kind === "failed") throw new Error(flushed.error.code);
    } finally {
      this.#backup = null;
      await this.#backend.close?.();
    }
  }

  #index(document: UserDocument): void {
    this.#records.clear();
    this.#namespaces.clear();
    const namespaces = new Map<UserNamespace, UserRecord[]>();
    for (const row of document.records) {
      this.#records.set(userRecordIdentity(row.namespace, row.key), row);
      let records = namespaces.get(row.namespace);
      if (records === undefined) {
        records = [];
        namespaces.set(row.namespace, records);
      }
      records.push(row);
    }
    for (const [namespace, rows] of namespaces)
      this.#namespaces.set(
        namespace,
        rows.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0)),
      );
  }

  async #read(): Promise<
    StorageResult<{ source: string | null; document: UserDocument }>
  > {
    if (this.#state !== null) return this.#state;
    const source = await this.#backend.read();
    if (source === null) {
      const document = emptyUserDocument();
      this.#state = ok({ source: null, document });
      this.#serializedRecords = new Map();
      this.#persistedRevision = 0;
      this.#index(document);
      return this.#state;
    }
    const parsed = parseUserDocumentWithCache(source);
    if (parsed.kind === "failed") {
      this.#state = parsed;
      return this.#state;
    }
    this.#state = ok({ source, document: parsed.value.document });
    this.#serializedRecords = parsed.value.serializedRecords;
    this.#persistedRevision = parsed.value.document.revision;
    this.#index(parsed.value.document);
    return this.#state;
  }

  #assembleSource(
    document: UserDocument,
    delta?: ReadonlyMap<string, string | null>,
    overrideCache?: ReadonlyMap<string, string>,
  ): string {
    const cache = overrideCache ?? this.#serializedRecords;
    const parts: string[] = new Array(document.records.length);
    for (let i = 0; i < document.records.length; i += 1) {
      const row = document.records[i]!;
      const identity = userRecordIdentity(row.namespace, row.key);
      const updated = delta?.get(identity);
      if (typeof updated === "string") {
        parts[i] = updated;
        continue;
      }
      let cached = cache.get(identity);
      if (cached === undefined) {
        cached = JSON.stringify(row);
        if (overrideCache === undefined)
          this.#serializedRecords.set(identity, cached);
      }
      parts[i] = cached;
    }
    return `{"format":"ascencio-user-data-json","schemaVersion":1,"revision":${document.revision},"records":[${parts.join(",")}]}`;
  }

  async #commit(
    document: UserDocument,
    expected: string | null,
    expectedRevision: number,
    serializedDelta: ReadonlyMap<string, string | null>,
    publishBeforeAcknowledgement: true,
  ): Promise<StorageResult<void>> {
    void publishBeforeAcknowledgement;
    const source = this.#assembleSource(document, serializedDelta);
    if (utf8ByteLengthExceeds(source, USER_DATA_MAX_BYTES))
      return fail("USER_DATA_TOO_LARGE");
    for (const [identity, serialized] of serializedDelta) {
      if (serialized === null) this.#serializedRecords.delete(identity);
      else this.#serializedRecords.set(identity, serialized);
    }
    this.#state = ok({ source, document });
    this.#index(document);
    this.#pending = { source, expected, expectedRevision };
    return this.#flush();
  }

  async #commitRestore(
    document: UserDocument,
    serializedRecords: Map<string, string>,
    expected: string | null,
    expectedRevision: number,
  ): Promise<StorageResult<void>> {
    const source = this.#assembleSource(document, undefined, serializedRecords);
    if (utf8ByteLengthExceeds(source, USER_DATA_MAX_BYTES))
      return fail("USER_DATA_TOO_LARGE");
    const result = await this.#backend.write(
      source,
      expected,
      expectedRevision,
    );
    if (result.kind === "ok") {
      this.#serializedRecords = serializedRecords;
      this.#state = ok({ source, document });
      this.#index(document);
      this.#persistedRevision = document.revision;
    }
    return result;
  }

  #run<T>(
    operation: () => Promise<StorageResult<T>>,
    restoring?: false,
  ): Promise<StorageResult<T>>;
  #run<T>(
    operation: () => Promise<StorageResult<T>>,
    restoring: true,
  ): Promise<StorageResult<T> | RestoreOutcomeUnknown>;
  #run<T>(
    operation: () => Promise<StorageResult<T>>,
    restoring = false,
  ): Promise<StorageResult<T> | RestoreOutcomeUnknown> {
    if (this.#closed) return Promise.resolve(fail("STORAGE_UNAVAILABLE"));
    const result = this.#tail
      .then(() => (this.#uncertain ? fail("STORAGE_UNAVAILABLE") : operation()))
      .catch((error: unknown) => {
        if (this.#state === null) this.#initializationError = error;
        if (
          error instanceof Error &&
          error.name === "UserWriteOutcomeUnknown"
        ) {
          this.#uncertain = true;
          if (restoring) return { kind: "restore-outcome-unknown" as const };
        }
        return fail(
          error instanceof Error && error.name === "QuotaExceededError"
            ? "STORAGE_QUOTA_EXCEEDED"
            : "STORAGE_UNAVAILABLE",
        );
      });
    this.#tail = result.then(() => {});
    return result;
  }
}

function ok<T>(value: T): StorageResult<T> {
  return { kind: "ok", value };
}
function fail(code: StorageCode): StorageResult<never> {
  return { kind: "failed", error: { code } };
}
