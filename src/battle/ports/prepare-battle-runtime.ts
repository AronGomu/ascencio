import {
  parseBattleRuntimeInput,
  type BattleRuntimeInput,
  type BattleRuntimeSource,
} from "./battle-runtime-source.ts";
import { warmPackedBattleRuntime } from "./battle-runtime-pack.ts";

// vendor/ocgcore-wasm/0.1.2/vendor-manifest.json: lib/ocgcore.sync.wasm.
const FROZEN_WASM_SHA256 =
  "7415337a6f88653b38e10faa3a087c0a5ab64dd27a7d7cf8a1e6872747c5c265";

/**
 * Validates the retained runtime snapshot, pinned WASM binary, and compiles the
 * WebAssembly module during startup without spawning and throwing away a
 * disposable Worker. Also pre-packs the transferable runtime payload so the
 * first real Duel Worker boot transfers in <1 ms.
 */
export async function prepareBattleRuntime(
  source: BattleRuntimeSource,
  signal: AbortSignal,
): Promise<void> {
  signal.throwIfAborted();
  let input: BattleRuntimeInput;
  try {
    input = await source.load(signal);
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof DOMException && error.name === "AbortError")
      throw error;
    const message =
      error instanceof Error ? error.message : "APP_REQUIRED_INPUT_FAILED";
    throw new Error(`ENGINE_PREPARATION_FAILED: ${message}`, { cause: error });
  }
  signal.throwIfAborted();
  try {
    const validated = parseBattleRuntimeInput(input);
    const digest = new Uint8Array(
      await crypto.subtle.digest("SHA-256", validated.wasmBinary),
    );
    const sha256 = Array.from(digest, (byte) =>
      byte.toString(16).padStart(2, "0"),
    ).join("");
    if (sha256 !== FROZEN_WASM_SHA256)
      throw new Error("BATTLE_RUNTIME_INVALID");
    signal.throwIfAborted();
    await WebAssembly.compile(validated.wasmBinary);
    signal.throwIfAborted();
    warmPackedBattleRuntime(validated);
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof DOMException && error.name === "AbortError")
      throw error;
    const message =
      error instanceof Error ? error.message : "ENGINE_PREPARATION_FAILED";
    throw new Error(`ENGINE_PREPARATION_FAILED: ${message}`, { cause: error });
  }
}
