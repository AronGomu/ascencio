import type { DuelCommand } from "../../src/battle/duel/contracts/duel-command.ts";
import { describe, expect, expectTypeOf, it, vi } from "vitest";
import { cardCode } from "../../src/cards/index.ts";
import {
  parseBattleRuntimeInput,
  prepareBattleRuntime,
  validateBattleRuntime,
  type BattleRuntimeInput,
  type InitializeRuntimeCommand,
} from "../../src/battle/ports/index.ts";
import { packBattleRuntimeForTransfer } from "../../src/battle/ports/battle-runtime-pack.ts";
import { unpackPackedBattleRuntimeResources } from "../../src/battle/ports/battle-runtime-unpack.ts";

function runtimeInput(): BattleRuntimeInput {
  return {
    schemaVersion: 1,
    snapshotId: "a".repeat(64),
    coreVersion: [11, 0],
    wasmBinary: new ArrayBuffer(8),
    cards: [
      {
        code: cardCode(1),
        alias: 0,
        setcodes: [],
        type: 0x11,
        level: 4,
        attribute: 1,
        race: "1",
        attack: 1_000,
        defense: 1_000,
        lscale: 0,
        rscale: 0,
        linkMarker: 0,
      },
    ],
    texts: [
      {
        code: cardCode(1),
        name: "Normal monster",
        description: "No script required.",
        strings: [],
      },
    ],
    scripts: [{ name: "utility.lua", source: "return {}" }],
    requiredScripts: { cards: [], globals: ["utility.lua"] },
    strings: {
      system: { "1": "Normal Summon" },
      victory: { "0x0": "Surrendered" },
      counter: {},
      setname: {},
    },
    allowedCardCodes: [cardCode(1)],
    ruleset: {
      id: "prototype-single-ruleset",
      revision: "prototype-2026-01",
      quantityByCode: [],
    },
    revisions: { babelCdb: "babel", cardScripts: "scripts" },
  };
}

function replacing(
  input: BattleRuntimeInput,
  changes: Partial<BattleRuntimeInput>,
): BattleRuntimeInput {
  return { ...input, ...changes };
}

describe("BattleRuntimeInput", () => {
  it("binds the public InitializeRuntimeCommand to the internal initialize union", () => {
    expectTypeOf<InitializeRuntimeCommand>().toEqualTypeOf<{
      readonly type: "initialize";
      readonly runtime: BattleRuntimeInput;
    }>();
    expectTypeOf<
      Extract<DuelCommand, { type: "initialize" }>
    >().toEqualTypeOf<InitializeRuntimeCommand>();
  });
  it("accepts clone-safe semantic runtime input while rejecting legacy Content initialization", () => {
    const input = runtimeInput();
    const parsed = parseBattleRuntimeInput(input);

    expect(parsed).toEqual(input);
    expect(parsed).not.toBe(input);
    expect(parsed.wasmBinary).toBe(input.wasmBinary);
    expect(parsed.cards[0]?.race).toBe("1");
    expect(() =>
      parseBattleRuntimeInput({
        catalogSha256: "a".repeat(64),
        snapshot: {},
        runtime: {},
        chapters: [],
      }),
    ).toThrow(new Error("BATTLE_RUNTIME_INVALID"));
  });

  it.each([
    [
      "duplicate cards",
      (input: BattleRuntimeInput) =>
        replacing(input, { cards: [...input.cards, input.cards[0]!] }),
    ],
    [
      "duplicate texts",
      (input: BattleRuntimeInput) =>
        replacing(input, { texts: [...input.texts, input.texts[0]!] }),
    ],
    [
      "duplicate scripts",
      (input: BattleRuntimeInput) =>
        replacing(input, { scripts: [...input.scripts, input.scripts[0]!] }),
    ],
    [
      "duplicate allowed codes",
      (input: BattleRuntimeInput) =>
        replacing(input, { allowedCardCodes: [cardCode(1), cardCode(1)] }),
    ],
    [
      "duplicate required globals",
      (input: BattleRuntimeInput) =>
        replacing(input, {
          requiredScripts: {
            cards: [],
            globals: ["utility.lua", "utility.lua"],
          },
        }),
    ],
    [
      "malformed script name",
      (input: BattleRuntimeInput) =>
        replacing(input, {
          scripts: [
            { name: "runtime/scripts/utility.lua", source: "return {}" },
          ],
        }),
    ],
    [
      "detached WASM",
      (input: BattleRuntimeInput) =>
        replacing(input, { wasmBinary: new ArrayBuffer(0) }),
    ],
    [
      "unsupported version",
      (input: BattleRuntimeInput) => replacing(input, { coreVersion: [12, 0] }),
    ],
  ])("rejects %s", (_, mutate) => {
    expect(() => parseBattleRuntimeInput(mutate(runtimeInput()))).toThrow(
      new Error("BATTLE_RUNTIME_INVALID"),
    );
  });

  it("rejects bounded oversized input before engine initialization", () => {
    const input = runtimeInput();
    expect(() =>
      parseBattleRuntimeInput(
        replacing(input, {
          scripts: [{ name: "utility.lua", source: "x".repeat(1_048_577) }],
        }),
      ),
    ).toThrow(new Error("BATTLE_RUNTIME_INVALID"));
  });

  it("requires indexed card/global inventory but permits genuinely unindexed normal cards", () => {
    const input = runtimeInput();
    expect(() => validateBattleRuntime(input)).not.toThrow();

    const indexed = replacing(input, {
      requiredScripts: { cards: ["c1.lua"], globals: ["utility.lua"] },
    });
    expect(() => validateBattleRuntime(indexed)).toThrow(
      new Error("BATTLE_RUNTIME_INVALID"),
    );
    expect(() =>
      validateBattleRuntime(
        replacing(input, {
          requiredScripts: { cards: [], globals: ["constant.lua"] },
        }),
      ),
    ).toThrow(new Error("BATTLE_RUNTIME_INVALID"));
  });

  it("keeps whole runtime support distinct from allowed chapter pool", () => {
    const input = runtimeInput();
    expect(() =>
      validateBattleRuntime(
        replacing(input, { allowedCardCodes: [cardCode(2)] }),
      ),
    ).toThrow(new Error("BATTLE_RUNTIME_INVALID"));
  });

  it("shares validated base payloads safely while rejecting any mutated copy", () => {
    const parsed = parseBattleRuntimeInput(runtimeInput());
    const sharedMode = parseBattleRuntimeInput({
      ...parsed,
      snapshotId: "b".repeat(64),
      wasmBinary: new ArrayBuffer(16),
      allowedCardCodes: [cardCode(1)],
      ruleset: {
        id: "chapter-01",
        revision: "chapter-01:rev",
        quantityByCode: [[cardCode(1), 1]],
      },
    });
    expect(sharedMode.cards).toBe(parsed.cards);
    expect(sharedMode.scripts).toBe(parsed.scripts);
    expect(sharedMode.ruleset.id).toBe("chapter-01");

    expect(() =>
      parseBattleRuntimeInput({ ...parsed, coreVersion: [12, 0] }),
    ).toThrow("BATTLE_RUNTIME_INVALID");
    expect(() =>
      parseBattleRuntimeInput({ ...parsed, allowedCardCodes: [cardCode(99)] }),
    ).toThrow("BATTLE_RUNTIME_INVALID");
    expect(() =>
      parseBattleRuntimeInput({ ...parsed, wasmBinary: new ArrayBuffer(0) }),
    ).toThrow("BATTLE_RUNTIME_INVALID");
  });

  it("packs and unpacks runtime payloads zero-copy and rejects corrupted buffers", () => {
    const base = runtimeInput();
    const rich = parseBattleRuntimeInput({
      ...base,
      cards: [
        {
          ...base.cards[0]!,
          code: cardCode(10),
          alias: 0,
          setcodes: [0x10, 0x2034],
          attack: -2,
          defense: -2,
          race: "18446744073709551615",
        },
        {
          ...base.cards[0]!,
          code: cardCode(20),
          alias: 10,
          type: 0x41,
        },
      ],
      texts: [
        {
          code: cardCode(10),
          name: "Blue-Eyes ● Test",
          description: "Line 1\n● Effect — UTF-8",
          strings: ["Hint ①", ""],
        },
        {
          code: cardCode(20),
          name: "Fusion Mate",
          description: "Extra Deck card",
          strings: [],
        },
      ],
      scripts: [
        { name: "c10.lua", source: "-- 日本語コメント\nreturn 10" },
        { name: "utility.lua", source: "return {}" },
      ],
      allowedCardCodes: [cardCode(10), cardCode(20)],
      ruleset: {
        id: "packed-ruleset",
        revision: "v1",
        quantityByCode: [[cardCode(10), 1]],
      },
    });

    const packed = packBattleRuntimeForTransfer(rich);
    expect(packed).not.toBeNull();
    expect(packed!.transfer).toHaveLength(2);
    expect(packed!.transfer[0]).toBe(rich.wasmBinary);
    expect(packed!.transfer[1]).toBe(packed!.command.runtime.packedRuntime);

    const unpacked = unpackPackedBattleRuntimeResources(
      packed!.command.runtime,
    );
    expect(unpacked.dependencies.cards.size).toBe(2);
    expect(unpacked.dependencies.cards.get(10)).toEqual({
      code: 10,
      alias: 0,
      setcodes: [0x10, 0x2034],
      type: 0x11,
      level: 4,
      attribute: 1,
      race: 18446744073709551615n,
      attack: -2,
      defense: -2,
      lscale: 0,
      rscale: 0,
      link_marker: 0,
    });
    expect(unpacked.dependencies.texts.get(10)).toEqual({
      code: 10,
      name: "Blue-Eyes ● Test",
      description: "Line 1\n● Effect — UTF-8",
      strings: ["Hint ①", ""],
    });
    expect(unpacked.dependencies.scripts.get("c10.lua")).toBe(
      "-- 日本語コメント\nreturn 10",
    );
    expect(unpacked.deckCatalog.get(20)?.canonicalZone).toBe("extra");
    expect(unpacked.deckCatalog.get(10)?.canonicalZone).toBe("main");
    expect(unpacked.allowedCardCodes.has(10)).toBe(true);
    expect(unpacked.allowedCardCodes.has(99)).toBe(false);
    expect(unpacked.deckRuleset.quantityByCode.get(10)).toBe(1);

    // Corrupt magic bytes must be rejected.
    const badMagic = packed!.command.runtime.packedRuntime.slice(0);
    new DataView(badMagic).setUint32(0, 0xdeadbeef, true);
    expect(() =>
      unpackPackedBattleRuntimeResources({
        ...packed!.command.runtime,
        packedRuntime: badMagic,
      }),
    ).toThrow("BATTLE_RUNTIME_INVALID");

    // Truncated buffer must be rejected.
    expect(() =>
      unpackPackedBattleRuntimeResources({
        ...packed!.command.runtime,
        packedRuntime: packed!.command.runtime.packedRuntime.slice(0, 32),
      }),
    ).toThrow("BATTLE_RUNTIME_INVALID");
  });

  it("prepareBattleRuntime validates without spawning a disposable Worker", async () => {
    const workerSpy = vi.fn(() => {
      throw new Error("prepareBattleRuntime must not spawn a Worker");
    });
    const originalWorker = (globalThis as Record<string, unknown>).Worker;
    (globalThis as Record<string, unknown>).Worker = workerSpy;
    try {
      // Unpinned WASM bytes fail cleanly with ENGINE_PREPARATION_FAILED without creating a Worker.
      await expect(
        prepareBattleRuntime(
          { load: async () => runtimeInput() },
          new AbortController().signal,
        ),
      ).rejects.toThrow("ENGINE_PREPARATION_FAILED");
      expect(workerSpy).not.toHaveBeenCalled();

      // Pre-aborted signal throws AbortError immediately.
      const aborted = new AbortController();
      aborted.abort();
      await expect(
        prepareBattleRuntime(
          { load: async () => runtimeInput() },
          aborted.signal,
        ),
      ).rejects.toMatchObject({ name: "AbortError" });
      expect(workerSpy).not.toHaveBeenCalled();
    } finally {
      (globalThis as Record<string, unknown>).Worker = originalWorker;
    }
  });
});
