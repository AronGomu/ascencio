import { describe, expect, it } from "vitest";
import { OcgDuelMode } from "../../vendor/ocgcore-wasm/0.1.2/dist/index.js";
import { DuelSession } from "../../src/battle/worker/engine/DuelSession.ts";
import { EngineDuelFlag } from "../../src/battle/worker/engine/engine-constants.ts";
import {
  createFakeOcgCoreAdapter,
  EMPTY_DECK,
  FAKE_DEPENDENCIES,
} from "../fixtures/fake-ocgcore-adapter.ts";

async function createdFlags(
  rules: "mr3" | "mr5",
  mode: "production" | "programmed",
): Promise<bigint> {
  const harness = await createFakeOcgCoreAdapter(() => ({ steps: [] }));
  const session = DuelSession.create({
    adapter: harness.adapter,
    dependencies: FAKE_DEPENDENCIES,
    playerDeck: EMPTY_DECK,
    opponentDeck: EMPTY_DECK,
    configuration:
      mode === "production"
        ? { mode, rules, seed: [1n, 2n, 3n, 4n] }
        : {
            mode,
            rules,
            seed: [1n, 2n, 3n, 4n],
            playerDeckOrder: EMPTY_DECK.main,
            opponentDeckOrder: EMPTY_DECK.main,
          },
  });
  try {
    const options = harness.createdDuelOptions[0];
    if (options === undefined)
      throw new Error("Core was never asked to create a duel");
    return options.flags;
  } finally {
    session.dispose();
  }
}

describe("duel session master rule flags", () => {
  it("matches the pinned adapter's own duel-mode exports", () => {
    expect(EngineDuelFlag.MODE_MR3).toBe(OcgDuelMode.MODE_MR3);
    expect(EngineDuelFlag.MODE_MR5).toBe(OcgDuelMode.MODE_MR5);
    expect(EngineDuelFlag.MODE_MR3).toBe(0xd1800n);
    expect(EngineDuelFlag.MODE_MR5).toBe(0x2e800n);
  });

  it("passes the exact MR3 flag for a Link-free profile", async () => {
    expect(await createdFlags("mr3", "production")).toBe(0xd1800n);
  });

  it("passes the exact MR5 flag for a Link profile", async () => {
    expect(await createdFlags("mr5", "production")).toBe(0x2e800n);
  });

  it("keeps programmed-only flags unchanged under either rule set", async () => {
    expect(await createdFlags("mr3", "programmed")).toBe(
      0xd1800n | EngineDuelFlag.PSEUDO_SHUFFLE,
    );
    expect(await createdFlags("mr5", "programmed")).toBe(
      0x2e800n | EngineDuelFlag.PSEUDO_SHUFFLE,
    );
  });
});

describe("duel session callback release and global script loading", () => {
  it("clears retained vendor callback closures on dispose and on creation failure", async () => {
    const diagnostics: string[] = [];
    const cards = new Map([
      [
        97590747,
        {
          code: 97590747,
          alias: 0,
          setcodes: [],
          type: 0x11,
          level: 4,
          attribute: 1,
          race: 1n,
          attack: 1000,
          defense: 1000,
          lscale: 0,
          rscale: 0,
          link_marker: 0,
        },
      ],
    ]);
    const scripts = new Map([
      ["constant.lua", "-- constant"],
      ["utility.lua", "-- utility"],
    ]);
    const dependencies = { ...FAKE_DEPENDENCIES, cards, scripts };
    const harness = await createFakeOcgCoreAdapter(() => ({ steps: [] }));
    const session = DuelSession.create({
      adapter: harness.adapter,
      dependencies,
      playerDeck: EMPTY_DECK,
      opponentDeck: EMPTY_DECK,
      configuration: {
        mode: "production",
        rules: "mr3",
        seed: [1n, 2n, 3n, 4n],
      },
      onEngineDiagnostic: ({ message }) => diagnostics.push(message),
    });
    const retained = harness.createdDuelOptions[0]!;
    expect(retained.cardReader(97590747)).toMatchObject({ code: 97590747 });
    expect(retained.scriptReader("constant.lua")).toBe("-- constant");
    retained.errorHandler?.(1, "active-diagnostic");
    expect(diagnostics).toEqual(["active-diagnostic"]);

    session.dispose();

    // Even when the frozen vendor Map keeps `retained` alive forever, its
    // callbacks must no longer reach dependencies or per-duel diagnostics.
    expect(retained.cardReader(97590747)).toBeNull();
    expect(retained.scriptReader("constant.lua")).toBeNull();
    retained.errorHandler?.(1, "post-dispose-diagnostic");
    expect(diagnostics).toEqual(["active-diagnostic"]);

    // Creation failure path (startDuel throws) must also release callbacks.
    const failingHarness = await createFakeOcgCoreAdapter(() => ({
      steps: [],
    }));
    failingHarness.adapter.startDuel = () => {
      throw new Error("startDuel failed");
    };
    expect(() =>
      DuelSession.create({
        adapter: failingHarness.adapter,
        dependencies,
        playerDeck: EMPTY_DECK,
        opponentDeck: EMPTY_DECK,
        configuration: {
          mode: "production",
          rules: "mr3",
          seed: [1n, 2n, 3n, 4n],
        },
        onEngineDiagnostic: ({ message }) => diagnostics.push(message),
      }),
    ).toThrow("startDuel failed");
    const failedRetained = failingHarness.createdDuelOptions[0]!;
    expect(failedRetained.cardReader(97590747)).toBeNull();
    expect(failedRetained.scriptReader("constant.lua")).toBeNull();
    failedRetained.errorHandler?.(1, "post-failure-diagnostic");
    expect(diagnostics).toEqual(["active-diagnostic"]);
  });

  it("skips duplicate loadScript calls for globals already loaded via scriptReader", async () => {
    const harness = await createFakeOcgCoreAdapter(() => ({ steps: [] }));
    const loadedNames: string[] = [];
    const originalLoadScript = harness.adapter.loadScript.bind(harness.adapter);
    harness.adapter.loadScript = (handle, name, content) => {
      loadedNames.push(name);
      if (name === "utility.lua") {
        // Simulate utility.lua loading proc_fusion.lua via Duel.LoadScript -> scriptReader.
        harness.createdDuelOptions[0]?.scriptReader("proc_fusion.lua");
      }
      return originalLoadScript(handle, name, content);
    };
    const scripts = new Map(FAKE_DEPENDENCIES.scripts);
    scripts.set("proc_fusion.lua", "-- fusion");
    scripts.set("extra_global.lua", "-- extra");
    scripts.set("c12345.lua", "-- card script");
    const session = DuelSession.create({
      adapter: harness.adapter,
      dependencies: { ...FAKE_DEPENDENCIES, scripts },
      playerDeck: EMPTY_DECK,
      opponentDeck: EMPTY_DECK,
      configuration: {
        mode: "production",
        rules: "mr3",
        seed: [1n, 2n, 3n, 4n],
      },
    });
    try {
      expect(loadedNames).toContain("constant.lua");
      expect(loadedNames).toContain("utility.lua");
      expect(loadedNames).toContain("extra_global.lua");
      expect(loadedNames).not.toContain("proc_fusion.lua");
      expect(loadedNames).not.toContain("c12345.lua");
    } finally {
      session.dispose();
    }
  });
});
