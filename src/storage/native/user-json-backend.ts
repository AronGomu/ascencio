import { invokeNative as invoke } from "./invoke.ts";
import type { StorageResult } from "../contracts/package.ts";
import type { UserJsonBackend } from "../json/user-data-store.ts";

const REVISION_PREFIX_RE =
  /^\s*\{\s*"format"\s*:\s*"ascencio-user-data-json"\s*,\s*"schemaVersion"\s*:\s*1\s*,\s*"revision"\s*:\s*(\d+)\s*,/;

function extractExpectedRevision(expected: string | null): number {
  if (expected === null) return 0;
  const match = REVISION_PREFIX_RE.exec(expected.slice(0, 256));
  if (match !== null) {
    const parsed = Number(match[1]);
    if (Number.isSafeInteger(parsed)) return parsed;
  }
  return (JSON.parse(expected) as { revision: number }).revision;
}

export function nativeUserJsonBackend(): UserJsonBackend {
  let sessionId: string | null = null;
  const read = async () => {
    const opened = await invoke<{ sessionId: string; source: string | null }>(
      "native_user_json_open",
    );
    sessionId = opened.sessionId;
    return opened.source;
  };
  return {
    read,
    async write(source, expected, expectedRevision) {
      const args = {
        sessionId,
        source,
        expectedRevision:
          expectedRevision !== undefined
            ? expectedRevision
            : extractExpectedRevision(expected),
      };
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          return await invoke<StorageResult<void>>(
            "native_user_json_commit",
            args,
          );
        } catch {
          /* Retry exact bytes/revision; native receipt makes acknowledgement idempotent. */
        }
      }
      const error = new Error("Native user save outcome is unknown");
      error.name = "UserWriteOutcomeUnknown";
      throw error;
    },
    async close() {
      if (sessionId !== null) {
        await invoke("native_user_json_close", { sessionId });
        sessionId = null;
      }
    },
  };
}
