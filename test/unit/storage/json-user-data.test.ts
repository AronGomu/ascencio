import { afterEach, describe, expect, it, vi } from "vitest";
import {
  JsonUserDataStore,
  type UserJsonBackend,
} from "../../../src/storage/json/user-data-store.ts";
import {
  emptyUserDocument,
  parseUserDocument,
} from "../../../src/storage/json/user-document.ts";

import { openNativeStorage } from "../../../src/storage/native/storage-client.ts";
import { DEFAULT_SHELL_SETTINGS } from "../../../src/shell/settings/index.ts";
import type { StorageResult } from "../../../src/storage/contracts/package.ts";
import type { RestoreOutcomeUnknown } from "../../../src/storage/contracts/user-data.ts";
import { allUserMutations } from "./user-data-test-records.ts";
import { nativeUserJsonBackend } from "../../../src/storage/native/user-json-backend.ts";

const native = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: native.invoke }));

function fixture() {
  let source: string | null = null;
  const backend: UserJsonBackend = {
    read: async () => source,
    write: async (next, expected) => {
      if (source !== expected)
        return { kind: "failed", error: { code: "STORAGE_CONFLICT" } };
      source = next;
      return { kind: "ok", value: undefined };
    },
  };
  return {
    backend,
    store: new JsonUserDataStore(backend),
    source: () => source,
    corrupt: (next: string) => {
      source = next;
    },
  };
}

const preference = (
  revision: number | null = null,
  payload = DEFAULT_SHELL_SETTINGS,
) => ({
  kind: "put" as const,
  namespace: "preferences" as const,
  key: "shell",
  expectedRevision: revision,
  payload,
});
function value<T>(result: StorageResult<T> | RestoreOutcomeUnknown): T {
  expect(result.kind).toBe("ok");
  if (result.kind !== "ok")
    throw new Error(
      result.kind === "failed" ? result.error.code : "RESTORE_OUTCOME_UNKNOWN",
    );
  return result.value;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe("JSON user persistence", () => {
  it("round-trips full decks, autosaves and structurally valid story saves", async () => {
    const f = fixture();
    const input = allUserMutations();
    value(await f.store.writeUser(input));
    const backup = value(await f.store.exportUserData());
    const reopened = new JsonUserDataStore(f.backend);
    for (const mutation of input) {
      if (mutation.kind !== "put") continue;
      expect(
        value(await reopened.readUser(mutation.namespace, mutation.key)),
      ).toMatchObject({ payload: mutation.payload });
    }
    const target = fixture();
    const preview = value(
      await target.store.inspectUserDataBackup(
        new File([backup], "user-data.json"),
      ),
    );
    value(
      await target.store.restoreUserData(
        preview.token,
        preview.currentRevision,
        true,
      ),
    );
    expect(value(await target.store.listUser("story"))).toHaveLength(1);
    expect(value(await target.store.listUser("decks"))).toHaveLength(1);
  });

  it("recognizes a completed native write when its reply is lost", async () => {
    let saved: string | null = null;
    native.invoke.mockImplementation(
      async (command: string, args?: { source: string }) => {
        if (command === "native_user_json_commit" && args) {
          if (saved === args.source) return { kind: "ok", value: undefined };
          saved = args.source;
          throw new Error("lost reply");
        }
        if (command === "native_user_json_open")
          return { sessionId: "writer", source: saved };
        throw new Error(command);
      },
    );
    const store = new JsonUserDataStore(nativeUserJsonBackend());
    value(await store.writeUser([preference()]));
    expect(value(await store.readUser("preferences", "shell"))).toMatchObject({
      payload: DEFAULT_SHELL_SETTINGS,
    });
  });

  it("blocks further saves if a native restore outcome cannot be established", async () => {
    const f = fixture();
    value(await f.store.writeUser([preference()]));
    const preview = value(
      await f.store.inspectUserDataBackup(
        new File([JSON.stringify(emptyUserDocument())], "empty.json"),
      ),
    );
    f.backend.write = async () => {
      const error = new Error("unknown");
      error.name = "UserWriteOutcomeUnknown";
      throw error;
    };
    expect(
      await f.store.restoreUserData(
        preview.token,
        preview.currentRevision,
        true,
      ),
    ).toEqual({ kind: "restore-outcome-unknown" });
    expect(await f.store.writeUser([preference(1)])).toMatchObject({
      kind: "failed",
      error: { code: "STORAGE_UNAVAILABLE" },
    });
  });
  it("persists preferences, decks and story-read logs together and reopens them", async () => {
    const f = fixture();
    value(
      await f.store.writeUser([
        preference(),
        {
          kind: "put",
          namespace: "deck-meta",
          key: "defaultDeck",
          expectedRevision: null,
          payload: "deck-1",
        },
        {
          kind: "put",
          namespace: "story-read-log",
          key: "read",
          expectedRevision: null,
          payload: { version: 1, beats: ["beat-1"] },
        },
      ]),
    );
    const reopened = new JsonUserDataStore(f.backend);
    expect(
      value(await reopened.readUser("preferences", "shell")),
    ).toMatchObject({ revision: 1, payload: DEFAULT_SHELL_SETTINGS });
    expect(value(await reopened.listUser("deck-meta"))).toHaveLength(1);
    expect(value(parseUserDocument(f.source()!)).revision).toBe(1);
  });

  it("keeps the whole prior snapshot when any mutation conflicts or fails validation", async () => {
    const f = fixture();
    value(await f.store.writeUser([preference()]));
    const before = f.source();
    expect(
      await f.store.writeUser([
        {
          kind: "put",
          namespace: "deck-meta",
          key: "defaultDeck",
          expectedRevision: null,
          payload: "new",
        },
        preference(),
      ]),
    ).toMatchObject({ kind: "failed", error: { code: "STORAGE_CONFLICT" } });
    expect(f.source()).toBe(before);
    expect(
      await f.store.writeUser([{ ...preference(1), payload: {} }]),
    ).toMatchObject({ kind: "failed", error: { code: "USER_DATA_INVALID" } });
    expect(f.source()).toBe(before);
  });

  it("exports JSON and restores every namespace only after an unchanged preview", async () => {
    const f = fixture();
    value(await f.store.writeUser([preference()]));
    const exported = value(await f.store.exportUserData());
    expect(exported.type).toBe("application/json");
    const backup = new File([exported], "backup.json");
    const preview = value(await f.store.inspectUserDataBackup(backup));
    expect(preview.counts.preferences).toBe(1);
    value(
      await f.store.writeUser([
        {
          kind: "delete",
          namespace: "preferences",
          key: "shell",
          expectedRevision: 1,
        },
      ]),
    );
    expect(
      await f.store.restoreUserData(
        preview.token,
        preview.currentRevision,
        true,
      ),
    ).toMatchObject({ kind: "failed", error: { code: "STORAGE_CONFLICT" } });
    const fresh = value(await f.store.inspectUserDataBackup(backup));
    value(
      await f.store.restoreUserData(fresh.token, fresh.currentRevision, true),
    );
    expect(value(await f.store.readUser("preferences", "shell"))).toMatchObject(
      { payload: DEFAULT_SHELL_SETTINGS },
    );
    expect(
      await f.store.restoreUserData(fresh.token, fresh.currentRevision, true),
    ).toMatchObject({ kind: "failed", error: { code: "STORAGE_CONFLICT" } });
  });

  it.each([
    "{}",
    "not JSON",
    "SQLite format 3\0",
    JSON.stringify({ ...emptyUserDocument(), schemaVersion: 2 }),
  ])(
    "rejects malformed backup without replacing live data: %s",
    async (source) => {
      const f = fixture();
      value(await f.store.writeUser([preference()]));
      const before = f.source();
      expect(
        await f.store.inspectUserDataBackup(new File([source], "backup.json")),
      ).toMatchObject({ kind: "failed", error: { code: "USER_DATA_INVALID" } });
      expect(f.source()).toBe(before);
    },
  );

  it("preserves corrupt live data instead of resetting it", async () => {
    const f = fixture();
    f.corrupt("damaged save");
    expect(await f.store.writeUser([preference()])).toMatchObject({
      kind: "failed",
      error: { code: "USER_DATA_INVALID" },
    });
    expect(f.source()).toBe("damaged save");
  });

  it("returns a quota failure without changing the saved snapshot", async () => {
    const f = fixture();
    value(await f.store.writeUser([preference()]));
    const before = f.source();
    f.backend.write = async () => {
      throw new DOMException("full", "QuotaExceededError");
    };
    expect(await f.store.writeUser([preference(1)])).toMatchObject({
      kind: "failed",
      error: { code: "STORAGE_QUOTA_EXCEEDED" },
    });
    expect(f.source()).toBe(before);
  });

  it("drains an accepted write on close and rejects subsequent writes", async () => {
    const f = fixture();
    const saved = f.store.writeUser([preference()]);
    await f.store.close();
    value(await saved);
    expect(f.source()).not.toBeNull();
    expect(await f.store.writeUser([preference(1)])).toMatchObject({
      kind: "failed",
      error: { code: "STORAGE_UNAVAILABLE" },
    });
  });

  it("native client saves JSON through file commands without SQLite user commands", async () => {
    const f = fixture();
    native.invoke.mockImplementation(
      async (
        command: string,
        args?: { source: string; expected: string | null },
      ) => {
        if (command === "native_package_stack")
          return {
            kind: "ok",
            value: {
              generation: 0,
              packages: [],
              readiness: { duel: false, story: false },
            },
          };
        if (command === "native_user_json_open")
          return { sessionId: "writer", source: await f.backend.read() };
        if (command === "native_user_json_commit" && args)
          return f.backend.write(args.source, f.source());
        if (command === "native_user_json_close") return;
        throw new Error(command);
      },
    );
    const client = value(await openNativeStorage());
    value(await client.userData.writeUser([preference()]));
    expect(value(await client.userData.exportUserData()).type).toBe(
      "application/json",
    );
    expect(
      native.invoke.mock.calls.every(
        ([command]) =>
          ![
            "native_user_read",
            "native_user_write",
            "native_user_export",
          ].includes(command),
      ),
    ).toBe(true);
    await client.close();
  });

  it("preserves cached untouched records and caller isolation across incremental writes and deletes", async () => {
    const f = fixture();
    const initial = allUserMutations();
    const written = value(await f.store.writeUser(initial));
    // Mutating the returned record must not corrupt the store's cached state or serialized bytes.
    const prefReturned = written.find((row) => row.namespace === "preferences");
    (
      prefReturned!.payload as { rotationNoticeDismissed: boolean }
    ).rotationNoticeDismissed = true;
    expect(
      value(await f.store.readUser("preferences", "shell"))?.payload,
    ).toEqual(DEFAULT_SHELL_SETTINGS);

    value(
      await f.store.writeUser([
        {
          kind: "put",
          namespace: "preferences",
          key: "shell",
          expectedRevision: 1,
          payload: {
            ...DEFAULT_SHELL_SETTINGS,
            rotationNoticeDismissed: true,
          },
        },
        {
          kind: "delete",
          namespace: "deck-meta",
          key: "lastOpened",
          expectedRevision: 1,
        },
      ]),
    );
    const parsed = value(parseUserDocument(f.source()!));
    expect(parsed.revision).toBe(2);
    expect(
      parsed.records.find(
        (r) => r.namespace === "preferences" && r.key === "shell",
      )?.payload,
    ).toMatchObject({ rotationNoticeDismissed: true });
    expect(
      parsed.records.find(
        (r) => r.namespace === "deck-meta" && r.key === "lastOpened",
      ),
    ).toBeUndefined();
    const initialDeck = initial.find(
      (m): m is Extract<typeof m, { readonly kind: "put" }> =>
        m.kind === "put" && m.namespace === "decks",
    );
    expect(
      parsed.records.find((r) => r.namespace === "decks")?.payload,
    ).toEqual(initialDeck?.payload);
  });

  it("nativeUserJsonBackend avoids full JSON.parse via numeric expectedRevision and handles IPC drops safely", async () => {
    let saved: string | null = null;
    const seenExpectedRevisions: number[] = [];
    const parseSpy = vi.spyOn(JSON, "parse");
    native.invoke.mockImplementation(
      async (
        command: string,
        args?: { source: string; expectedRevision: number },
      ) => {
        if (command === "native_user_json_open")
          return { sessionId: "writer", source: saved };
        if (command === "native_user_json_commit" && args) {
          seenExpectedRevisions.push(args.expectedRevision);
          saved = args.source;
          return { kind: "ok", value: undefined };
        }
        if (command === "native_user_json_close") return;
        throw new Error(command);
      },
    );
    const backend = nativeUserJsonBackend();
    const store = new JsonUserDataStore(backend);
    value(await store.writeUser([preference()]));
    parseSpy.mockClear();
    value(
      await store.writeUser([
        preference(1, {
          ...DEFAULT_SHELL_SETTINGS,
          rotationNoticeDismissed: true,
        }),
      ]),
    );
    expect(seenExpectedRevisions).toEqual([0, 1]);
    // Direct 2-arg caller with standard prefix also skips full JSON.parse.
    parseSpy.mockClear();
    await backend.write(saved!, saved!);
    expect(parseSpy).not.toHaveBeenCalled();
    expect(seenExpectedRevisions.at(-1)).toBe(2);
    // Direct 2-arg caller with non-standard key order falls back cleanly to JSON.parse.
    await backend.write(
      saved!,
      JSON.stringify({
        records: [],
        revision: 7,
        schemaVersion: 1,
        format: "ascencio-user-data-json",
      }),
    );
    expect(seenExpectedRevisions.at(-1)).toBe(7);

    // Persistent double IPC failure transitions store to uncertain without corrupting saved bytes.
    const beforeDrop = saved;
    native.invoke.mockImplementation(async (command: string) => {
      if (command === "native_user_json_commit")
        throw new Error("IPC channel dropped");
      if (command === "native_user_json_close") return;
      throw new Error(command);
    });
    expect(
      await store.writeUser([
        preference(2, {
          ...DEFAULT_SHELL_SETTINGS,
          rotationNoticeDismissed: false,
        }),
      ]),
    ).toEqual({ kind: "failed", error: { code: "STORAGE_UNAVAILABLE" } });
    expect(store.persistence.uncertain).toBe(true);
    expect(saved).toBe(beforeDrop);
    // Subsequent writes stay blocked while uncertain.
    expect(await store.writeUser([preference(3)])).toEqual({
      kind: "failed",
      error: { code: "STORAGE_UNAVAILABLE" },
    });
    await store.close();
    parseSpy.mockRestore();
  });
});
