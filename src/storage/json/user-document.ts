import type { StorageResult } from "../contracts/package.ts";
import type { UserNamespace, UserRecord } from "../contracts/user-data.ts";
import {
  utf8ByteLengthExceeds,
  validateUserRecordPayloadSerialized,
} from "../schema/user-record-validation.ts";

export const USER_DATA_MAX_BYTES = 256 * 1024 * 1024;
export const USER_NAMESPACES = [
  "decks",
  "deck-meta",
  "deck-autosaves",
  "story",
  "preferences",
  "story-read-log",
] as const satisfies readonly UserNamespace[];

const USER_NAMESPACE_SET = new Set<string>(USER_NAMESPACES);
const hasOwnEnumerable = Object.prototype.propertyIsEnumerable;

export interface UserDocument {
  readonly format: "ascencio-user-data-json";
  readonly schemaVersion: 1;
  readonly revision: number;
  readonly records: readonly UserRecord[];
}

export function userRecordIdentity(
  namespace: UserNamespace,
  key: string,
): string {
  // Valid keys forbid NUL and namespaces are ASCII identifiers, so NUL is a lossless separator.
  return `${namespace}\0${key}`;
}

export function serializeUserRecordFromPayload(
  namespace: UserNamespace,
  key: string,
  revision: number,
  serializedPayload: string,
): string {
  return `{"namespace":${JSON.stringify(namespace)},"key":${JSON.stringify(key)},"revision":${revision},"payload":${serializedPayload}}`;
}

export function emptyUserDocument(): UserDocument {
  return {
    format: "ascencio-user-data-json",
    schemaVersion: 1,
    revision: 0,
    records: [],
  };
}

export function isUserNamespace(value: unknown): value is UserNamespace {
  return typeof value === "string" && USER_NAMESPACE_SET.has(value);
}

export function validUserKey(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= 256 &&
    !value.includes("\0")
  );
}

export function safeRevision(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

export function payloadRevisionMatches(
  namespace: UserNamespace,
  payload: unknown,
  revision: number,
): boolean {
  if (namespace === "decks") {
    const value = payload as { deck?: { revision?: unknown } } | null;
    return value?.deck?.revision === revision;
  }
  if (namespace === "story")
    return (payload as { revision?: unknown } | null)?.revision === revision;
  return true;
}

export function parseUserDocument(source: string): StorageResult<UserDocument> {
  const parsed = parseUserDocumentWithCache(source);
  return parsed.kind === "failed"
    ? parsed
    : { kind: "ok", value: parsed.value.document };
}

export function parseUserDocumentWithCache(source: string): StorageResult<{
  readonly document: UserDocument;
  readonly serializedRecords: Map<string, string>;
}> {
  if (utf8ByteLengthExceeds(source, USER_DATA_MAX_BYTES))
    return { kind: "failed", error: { code: "USER_DATA_TOO_LARGE" } };
  try {
    const value: unknown = JSON.parse(source);
    if (
      !object(value) ||
      !hasExactKeys4(value, "format", "schemaVersion", "revision", "records") ||
      value.format !== "ascencio-user-data-json" ||
      value.schemaVersion !== 1 ||
      !safeRevision(value.revision) ||
      !Array.isArray(value.records)
    )
      return invalid();
    const serializedRecords = new Map<string, string>();
    for (let i = 0; i < value.records.length; i += 1) {
      const record: unknown = value.records[i];
      if (
        !object(record) ||
        !hasExactKeys4(record, "namespace", "key", "revision", "payload") ||
        !isUserNamespace(record.namespace) ||
        !validUserKey(record.key) ||
        !safeRevision(record.revision) ||
        record.revision === 0
      )
        return invalid();
      const payload = validateUserRecordPayloadSerialized(
        record.namespace,
        record.key,
        record.payload,
      );
      if (payload.kind === "failed") return payload;
      if (
        !payloadRevisionMatches(
          record.namespace,
          record.payload,
          record.revision,
        )
      )
        return invalid();
      const identity = userRecordIdentity(record.namespace, record.key);
      if (serializedRecords.has(identity)) return invalid();
      serializedRecords.set(
        identity,
        serializeUserRecordFromPayload(
          record.namespace,
          record.key,
          record.revision,
          payload.value.serialized,
        ),
      );
    }
    return {
      kind: "ok",
      value: {
        document: value as unknown as UserDocument,
        serializedRecords,
      },
    };
  } catch {
    return invalid();
  }
}

function hasExactKeys4(
  value: Record<string, unknown>,
  k1: string,
  k2: string,
  k3: string,
  k4: string,
): boolean {
  let count = 0;
  for (const key in value) {
    if (Object.hasOwn(value, key)) count += 1;
  }
  return (
    count === 4 &&
    hasOwnEnumerable.call(value, k1) &&
    hasOwnEnumerable.call(value, k2) &&
    hasOwnEnumerable.call(value, k3) &&
    hasOwnEnumerable.call(value, k4)
  );
}

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function invalid(): StorageResult<never> {
  return { kind: "failed", error: { code: "USER_DATA_INVALID" } };
}
