import type { StorageResult } from "./package.ts";

export type UserNamespace =
  | "decks"
  | "deck-meta"
  | "deck-autosaves"
  | "story"
  | "preferences"
  | "story-read-log";

export interface UserRecord {
  readonly namespace: UserNamespace;
  readonly key: string;
  readonly revision: number;
  readonly payload: unknown;
}

export type UserMutation =
  | {
      readonly kind: "put";
      readonly namespace: UserNamespace;
      readonly key: string;
      readonly expectedRevision: number | null;
      readonly payload: unknown;
    }
  | {
      readonly kind: "delete";
      readonly namespace: UserNamespace;
      readonly key: string;
      readonly expectedRevision: number;
    };

export interface BackupPreview {
  readonly token: string;
  readonly currentRevision: number;
  readonly counts: Readonly<Record<UserNamespace, number>>;
}

/** Local transport outcome only; never an authoritative Worker response. */
export interface RestoreOutcomeUnknown {
  readonly kind: "restore-outcome-unknown";
}

export type RestoreUserDataResult =
  StorageResult<{ readonly revision: number }> | RestoreOutcomeUnknown;

export interface UserDataStore {
  /** Present on the initialized native memory store; fixture ports may omit it. */
  readonly persistence?: {
    readonly acceptedRevision: number;
    readonly persistedRevision: number;
    readonly dirty: boolean;
    readonly uncertain: boolean;
  };
  flush?(): Promise<StorageResult<void>>;
  readUser(
    namespace: UserNamespace,
    key: string,
  ): Promise<StorageResult<UserRecord | null>>;
  /** Optional zero-clone projection for read-only callers that clone only the extracted view. */
  readUserProjected?<T>(
    namespace: UserNamespace,
    key: string,
    project: (record: UserRecord | null) => T,
  ): Promise<StorageResult<T>>;
  listUser(
    namespace: UserNamespace,
  ): Promise<StorageResult<readonly UserRecord[]>>;
  /** Optional zero-clone projection for callers that only need a validated subset of each row. */
  listUserProjected?<T>(
    namespace: UserNamespace,
    project: (record: UserRecord) => T,
  ): Promise<StorageResult<readonly T[]>>;
  writeUser(
    mutations: readonly UserMutation[],
  ): Promise<StorageResult<readonly UserRecord[]>>;
  exportUserData(): Promise<StorageResult<Blob>>;
  inspectUserDataBackup(file: File): Promise<StorageResult<BackupPreview>>;
  restoreUserData(
    token: string,
    expectedRevision: number,
    confirmed: true,
  ): Promise<RestoreUserDataResult>;
}
