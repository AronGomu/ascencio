import * as packageHost from "../../src/battle/app/bots/package-host.ts";
import {
  TEST_RUNTIME_INPUT,
  TEST_RUNTIME_SOURCE,
} from "../fixtures/installed-gameplay.ts";
import { describe, expect, it, vi } from "vitest";
import type { DuelCommand } from "../../src/battle/duel/contracts/duel-command.ts";
import type { DuelWorkerEvent } from "../../src/battle/duel/contracts/duel-worker-event.ts";
import type { DuelDiagnosticTrace } from "../../src/battle/duel/contracts/duel-diagnostics.ts";
import {
  choiceId,
  duelId,
  promptId,
  snapshotId,
} from "../../src/battle/duel/contracts/ids.ts";
import {
  DuelWorkerClient,
  type DuelWorkerPort,
} from "../../src/battle/app/DuelWorkerClient.ts";
import { createDuelStore } from "../../src/battle/app/stores/duel-store.ts";
import type { InteractionKey } from "../../src/battle/app/prompts/interaction-spec.ts";
import type { DuelDeckSelection } from "../../src/battle/duel/contracts/duel-deck-selection.ts";
import type { DeckId } from "../../src/battle/duel/presets/deck-catalog.ts";

function preset(id: DeckId): DuelDeckSelection {
  return { kind: "preset", deckId: id };
}

class FakeWorkerPort implements DuelWorkerPort {
  onmessage: ((event: MessageEvent<unknown>) => void) | null = null;
  onerror: ((event: ErrorEvent) => void) | null = null;
  onmessageerror: ((event: MessageEvent<unknown>) => void) | null = null;
  onexit: ((event: Event) => void) | null = null;
  readonly commands: DuelCommand[] = [];
  readonly transfers: Transferable[][] = [];
  terminated = false;
  postError: Error | null = null;

  postMessage(command: DuelCommand, transfer: Transferable[] = []): void {
    if (this.postError !== null) throw this.postError;
    this.transfers.push([...transfer]);
    this.commands.push(structuredClone(command, { transfer }));
  }

  terminate(): void {
    this.terminated = true;
  }

  emit(event: DuelWorkerEvent): void {
    this.onmessage?.({ data: event } as MessageEvent<DuelWorkerEvent>);
  }

  emitRaw(value: unknown): void {
    this.onmessage?.({ data: value } as MessageEvent<unknown>);
  }

  emitError(message: string): void {
    this.onerror?.({
      message,
      preventDefault: vi.fn(),
    } as unknown as ErrorEvent);
  }

  emitMessageError(): void {
    this.onmessageerror?.({ data: undefined } as MessageEvent<unknown>);
  }

  emitExit(): void {
    this.onexit?.({} as Event);
  }
}

function createHarness(disposalTimeoutMs = 50): {
  readonly client: DuelWorkerClient;
  readonly workers: FakeWorkerPort[];
} {
  const workers: FakeWorkerPort[] = [];
  const client = new DuelWorkerClient({
    workerFactory: () => {
      const worker = new FakeWorkerPort();
      workers.push(worker);
      return worker;
    },
    disposalTimeoutMs,
    logger: { info: vi.fn(), error: vi.fn() },
  });
  return { client, workers };
}

const promptEvent: DuelWorkerEvent = {
  type: "prompt",
  prompt: {
    id: promptId("worker-prompt-1"),
    kind: "yesNo",
    player: 0,
    title: "Confirm",
    choices: [
      { id: choiceId("yes"), label: "Yes", action: "yes" },
      { id: choiceId("no"), label: "No", action: "no" },
    ],
    minimum: 1,
    maximum: 1,
    cancelable: false,
    ordered: false,
  },
};

const BOUNDARY_TRACE: DuelDiagnosticTrace = {
  schemaVersion: 2,
  sensitivity: "contains-production-seed",
  presetId: "mvp-preset-v1",
  snapshotId: snapshotId("a".repeat(64)),
  seed: ["1", "2", "3", "4"],
  coreVersion: [11, 0],
  revisions: {
    enginePackage: "ocgcore-wasm",
    engineVersion: "0.1.2",
    babelCdb: "babel",
    cardScripts: "scripts",
    distribution: "strings",
    activeImageManifestSha256: "b".repeat(64),
  },
  entries: [],
};

describe("DuelWorkerClient", () => {
  it("sends initialize, start, and each prompt response at most once", async () => {
    const { client, workers } = createHarness();
    const worker = workers[0]!;

    expect(client.initialize(TEST_RUNTIME_SOURCE)).toBe(true);
    expect(client.initialize(TEST_RUNTIME_SOURCE)).toBe(false);
    await vi.waitFor(() => expect(worker.commands).toHaveLength(1));
    worker.emit({ type: "ready", coreVersion: [11, 0] });

    const session = client.startDuel(
      duelId("mvp-preset-v1"),
      { kind: "preset", deckId: "chapter-one-starter" },
      { kind: "preset", deckId: "chapter-one-practice" },
    );
    expect(session).toMatchObject({
      workerGeneration: 1,
      sessionGeneration: 1,
    });
    expect(
      client.startDuel(
        duelId("mvp-preset-v1"),
        { kind: "preset", deckId: "chapter-one-starter" },
        { kind: "preset", deckId: "chapter-one-practice" },
      ),
    ).toBeNull();

    worker.emit(promptEvent);
    expect(client.respond(promptEvent.prompt.id, [choiceId("yes")])).toBe(true);
    expect(client.respond(promptEvent.prompt.id, [choiceId("yes")])).toBe(
      false,
    );
    expect(client.respond(promptId("previous-prompt"), [choiceId("yes")])).toBe(
      false,
    );

    expect(worker.commands[0]).toEqual({
      type: "initialize",
      runtime: expect.objectContaining({
        schemaVersion: 1,
        snapshotId: "c".repeat(64),
        wasmBinary: expect.any(ArrayBuffer),
      }),
    });
    expect(worker.commands.slice(1)).toEqual([
      {
        type: "startDuel",
        duelId: "mvp-preset-v1",
        player: { kind: "preset", deckId: "chapter-one-starter" },
        opponent: { kind: "preset", deckId: "chapter-one-practice" },
      },
      {
        type: "respond",
        promptId: "worker-prompt-1",
        choiceIds: ["yes"],
      },
    ]);
  });

  it("sends one restore per failure and answers the prompt it hands back", () => {
    const { client, workers } = createHarness();
    const worker = workers[0]!;

    /* Nothing to rebuild before a duel has run. */
    expect(client.restore()).toBe(false);
    client.initialize(TEST_RUNTIME_SOURCE);
    worker.emit({ type: "ready", coreVersion: [11, 0] });
    client.startDuel(
      duelId("mvp-preset-v1"),
      { kind: "preset", deckId: "chapter-one-starter" },
      { kind: "preset", deckId: "chapter-one-practice" },
    );
    worker.emit(promptEvent);
    /* A live duel is restored by playing it, not by rebuilding it. */
    expect(client.restore()).toBe(false);
    expect(client.respond(promptEvent.prompt.id, [choiceId("yes")])).toBe(true);
    worker.emit({
      type: "error",
      error: {
        code: "engine_error",
        message: "ocgcore rejected the previous response",
        recoverable: false,
      },
      canRestore: true,
    });

    expect(client.restore()).toBe(true);
    /* One replay at a time: a second click cannot race the first. */
    expect(client.restore()).toBe(false);
    worker.emit({ type: "restored" });
    worker.emit(promptEvent);

    /* The rebuilt duel stops on the prompt this client already answered
       once, and answering it again is the whole point. */
    expect(client.respond(promptEvent.prompt.id, [choiceId("no")])).toBe(true);
    expect(worker.commands.filter(({ type }) => type === "restore")).toEqual([
      { type: "restore" },
    ]);
    expect(worker.commands.filter(({ type }) => type === "respond")).toEqual([
      { type: "respond", promptId: "worker-prompt-1", choiceIds: ["yes"] },
      { type: "respond", promptId: "worker-prompt-1", choiceIds: ["no"] },
    ]);
  });

  it("lets a refused replay be attempted again", () => {
    const { client, workers } = createHarness();
    const worker = workers[0]!;
    client.initialize(TEST_RUNTIME_SOURCE);
    worker.emit({ type: "ready", coreVersion: [11, 0] });
    client.startDuel(
      duelId("mvp-preset-v1"),
      { kind: "preset", deckId: "chapter-one-starter" },
      { kind: "preset", deckId: "chapter-one-practice" },
    );
    worker.emit(promptEvent);
    client.respond(promptEvent.prompt.id, [choiceId("yes")]);
    worker.emit({
      type: "error",
      error: {
        code: "engine_error",
        message: "ocgcore rejected the previous response",
        recoverable: false,
      },
      canRestore: true,
    });

    expect(client.restore()).toBe(true);
    worker.emit({ type: "restore_failed", reason: "replay_failed" });
    expect(client.restore()).toBe(true);
    expect(worker.commands.filter(({ type }) => type === "restore")).toEqual([
      { type: "restore" },
      { type: "restore" },
    ]);
  });

  it("emits one Worker response across field and prompt-control submits", async () => {
    const { client, workers } = createHarness();
    const worker = workers[0]!;
    const store = createDuelStore(client, TEST_RUNTIME_SOURCE);
    let key: InteractionKey | null = null;
    const unsubscribe = store.subscribe((state) => {
      key = state.interactionSession.key;
    });
    client.initialize(TEST_RUNTIME_SOURCE);
    worker.emit({ type: "ready", coreVersion: [11, 0] });
    expect(
      store.start(
        preset("chapter-one-starter"),
        preset("chapter-one-practice"),
      ),
    ).toBe(true);
    worker.emit(promptEvent);
    if (key === null) throw new Error("Expected active interaction key");

    expect(
      store.dispatchInteraction({
        type: "toggleChoice",
        key,
        choiceId: choiceId("yes"),
      }),
    ).toBe(true);
    expect(store.dispatchInteraction({ type: "confirm", key })).toBe(true);
    expect(store.respond([choiceId("yes")])).toBe(false);
    expect(
      worker.commands.filter((command) => command.type === "respond"),
    ).toEqual([
      {
        type: "respond",
        promptId: promptEvent.prompt.id,
        choiceIds: [choiceId("yes")],
      },
    ]);

    unsubscribe();
    const disposal = store.destroy();
    worker.emit({ type: "disposed", clean: true });
    await disposal;
  });

  it.each(["invalid_response", "stale_prompt"] as const)(
    "restores one response attempt after recoverable %s rejection",
    (code) => {
      const { client, workers } = createHarness();
      const worker = workers[0]!;
      client.initialize(TEST_RUNTIME_SOURCE);
      worker.emit({ type: "ready", coreVersion: [11, 0] });
      client.startDuel(
        duelId("mvp-preset-v1"),
        { kind: "preset", deckId: "chapter-one-starter" },
        { kind: "preset", deckId: "chapter-one-practice" },
      );
      worker.emit(promptEvent);

      expect(client.respond(promptEvent.prompt.id, [choiceId("yes")])).toBe(
        true,
      );
      worker.emit({
        type: "error",
        error: {
          code,
          message: "Try another selection",
          recoverable: true,
        },
      });
      expect(client.respond(promptEvent.prompt.id, [choiceId("no")])).toBe(
        true,
      );
      expect(
        worker.commands.filter((command) => command.type === "respond"),
      ).toHaveLength(2);
    },
  );

  it("deduplicates diagnostic requests until the Worker responds", () => {
    const { client, workers } = createHarness();
    const worker = workers[0]!;
    client.initialize(TEST_RUNTIME_SOURCE);
    worker.emit({ type: "ready", coreVersion: [11, 0] });
    client.startDuel(
      duelId("mvp-preset-v1"),
      { kind: "preset", deckId: "chapter-one-starter" },
      { kind: "preset", deckId: "chapter-one-practice" },
    );
    worker.emit({
      type: "result",
      result: { type: "surrendered", winner: 1, loser: 0 },
    });

    expect(client.requestDiagnostics()).toBe(true);
    expect(client.requestDiagnostics()).toBe(false);
    worker.emit({
      type: "diagnostics",
      trace: {
        schemaVersion: 2,
        sensitivity: "contains-production-seed",
        presetId: "mvp-preset-v1",
        snapshotId: snapshotId("a".repeat(64)),
        seed: ["1", "2", "3", "4"],
        coreVersion: [11, 0],
        revisions: {
          enginePackage: "ocgcore-wasm",
          engineVersion: "0.1.2",
          babelCdb: "babel",
          cardScripts: "scripts",
          distribution: "strings",
          activeImageManifestSha256: "b".repeat(64),
        },
        entries: [],
      },
    });
    expect(client.requestDiagnostics()).toBe(true);
    expect(
      worker.commands.filter(({ type }) => type === "requestDiagnostics"),
    ).toHaveLength(2);
  });

  it("bounds a diagnostic request and replaces an unresponsive Worker", async () => {
    vi.useFakeTimers();
    try {
      const workers: FakeWorkerPort[] = [];
      const client = new DuelWorkerClient({
        workerFactory: () => {
          const worker = new FakeWorkerPort();
          workers.push(worker);
          return worker;
        },
        commandTimeoutMs: 25,
        logger: { info: vi.fn(), error: vi.fn() },
      });
      const received: DuelWorkerEvent[] = [];
      client.subscribe(({ event }) => received.push(event));
      client.initialize(TEST_RUNTIME_SOURCE);
      workers[0]?.emit({ type: "ready", coreVersion: [11, 0] });
      client.startDuel(
        duelId("mvp-preset-v1"),
        { kind: "preset", deckId: "chapter-one-starter" },
        { kind: "preset", deckId: "chapter-one-practice" },
      );
      workers[0]?.emit({
        type: "result",
        result: { type: "surrendered", winner: 1, loser: 0 },
      });

      expect(client.requestDiagnostics()).toBe(true);
      await vi.advanceTimersByTimeAsync(25);

      expect(workers[0]?.terminated).toBe(true);
      expect(workers).toHaveLength(2);
      expect(received.at(-1)).toMatchObject({
        type: "error",
        error: { code: "process_timeout" },
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps a response timeout armed when concurrent diagnostics completes first", async () => {
    vi.useFakeTimers();
    try {
      const workers: FakeWorkerPort[] = [];
      const client = new DuelWorkerClient({
        workerFactory: () => {
          const worker = new FakeWorkerPort();
          workers.push(worker);
          return worker;
        },
        commandTimeoutMs: 25,
        logger: { info: vi.fn(), error: vi.fn() },
      });
      const received: DuelWorkerEvent[] = [];
      client.subscribe(({ event }) => received.push(event));
      client.initialize(TEST_RUNTIME_SOURCE);
      workers[0]?.emit({ type: "ready", coreVersion: [11, 0] });
      client.startDuel(
        duelId("mvp-preset-v1"),
        { kind: "preset", deckId: "chapter-one-starter" },
        { kind: "preset", deckId: "chapter-one-practice" },
      );
      workers[0]?.emit(promptEvent);

      expect(client.requestDiagnostics()).toBe(true);
      expect(client.respond(promptEvent.prompt.id, [choiceId("yes")])).toBe(
        true,
      );
      workers[0]?.emit({ type: "diagnostics", trace: BOUNDARY_TRACE });
      await vi.advanceTimersByTimeAsync(25);

      expect(workers[0]?.terminated).toBe(true);
      expect(workers).toHaveLength(2);
      expect(received.at(-1)).toMatchObject({
        type: "error",
        error: { code: "process_timeout" },
      });
    } finally {
      vi.useRealTimers();
    }
  });

  /* The Worker reports an uncertain cleanup by pushing a trace nobody asked
     for and then disposing itself uncleanly. The replacement it forces starts
     at session generation zero, so `requestDiagnostics` is refused from here
     on: this push is the only copy of the trace that will ever exist. Gate the
     download in the UI, never the delivery here. */
  it("keeps delivering a boundary-failure trace the replacement cannot resend", () => {
    const { client, workers } = createHarness();
    const worker = workers[0]!;
    const store = createDuelStore(client, TEST_RUNTIME_SOURCE);
    const seen: (DuelDiagnosticTrace | null)[] = [];
    const unsubscribe = store.subscribe((state) => {
      seen.push(state.diagnostics);
    });
    client.initialize(TEST_RUNTIME_SOURCE);
    worker.emit({ type: "ready", coreVersion: [11, 0] });
    expect(
      store.start(
        preset("chapter-one-starter"),
        preset("chapter-one-practice"),
      ),
    ).toBe(true);

    worker.emit({
      type: "error",
      error: {
        code: "engine_error",
        message: "ocgcore rejected the previous response",
        recoverable: false,
      },
    });
    worker.emit({ type: "diagnostics", trace: BOUNDARY_TRACE });
    worker.emit({ type: "disposed", clean: false });

    /* Deep equality, not identity: `parseDuelWorkerEvent` rebuilds every
       inbound event (`duel-worker-event.ts:263`), so the store holds a clone. */
    expect(seen.at(-1)).toStrictEqual(BOUNDARY_TRACE);
    expect(client.requestDiagnostics()).toBe(false);
    expect(worker.terminated).toBe(true);
    expect(workers).toHaveLength(2);
    unsubscribe();
  });

  it.each(["replace", "dispose"] as const)(
    "suppresses every late non-disposal event during %s",
    async (operation) => {
      const { client, workers } = createHarness();
      const store = createDuelStore(client, TEST_RUNTIME_SOURCE);
      const states: unknown[] = [];
      const unsubscribe = store.subscribe((state) => states.push(state));
      const received: DuelWorkerEvent[] = [];
      client.subscribe(({ event }) => received.push(event));
      const first = workers[0]!;
      const pending = client[operation]();
      const count = states.length;
      first.emit({ type: "ready", coreVersion: [11, 0] });
      first.emit(promptEvent);
      first.emit({
        type: "result",
        result: { type: "surrendered", winner: 1, loser: 0 },
      });
      first.emit({
        type: "error",
        error: { code: "engine_error", message: "late", recoverable: false },
      });
      first.emitRaw({ type: "invalid" });
      first.emitError("late error");
      first.emitMessageError();
      first.emitExit();
      expect(received).toEqual([]);
      expect(states).toHaveLength(count);
      first.emit({ type: "disposed", clean: true });
      await expect(pending).resolves.toEqual({ graceful: true });
      expect(first.terminated).toBe(true);
      if (operation === "replace") {
        expect(workers).toHaveLength(2);
        expect(client.initialize(TEST_RUNTIME_SOURCE)).toBe(true);
        await vi.waitFor(() => expect(workers[1]!.commands).toHaveLength(1));
        workers[1]!.emit({ type: "ready", coreVersion: [11, 0] });
        expect(received).toEqual([{ type: "ready", coreVersion: [11, 0] }]);
      } else expect(workers).toHaveLength(1);
      unsubscribe();
    },
  );

  it("keeps a replace/dispose race closed while acknowledging disposal", async () => {
    const { client, workers } = createHarness();
    const received: DuelWorkerEvent[] = [];
    client.subscribe(({ event }) => received.push(event));
    const replacement = client.replace();
    const disposal = client.dispose();
    workers[0]!.emit({ type: "ready", coreVersion: [11, 0] });
    workers[0]!.emit(promptEvent);
    expect(received).toEqual([]);
    workers[0]!.emit({ type: "disposed", clean: true });
    await expect(replacement).resolves.toEqual({ graceful: true });
    await expect(disposal).resolves.toEqual({ graceful: true });
    expect(workers).toHaveLength(1);
    expect(workers[0]!.commands).toEqual([{ type: "dispose" }]);
    expect(client.initialize(TEST_RUNTIME_SOURCE)).toBe(false);
  });

  it("suppresses events delivered synchronously while posting dispose", async () => {
    const { client, workers } = createHarness();
    const received: DuelWorkerEvent[] = [];
    client.subscribe(({ event }) => received.push(event));
    vi.spyOn(workers[0]!, "postMessage").mockImplementation(() => {
      workers[0]!.emit({ type: "ready", coreVersion: [11, 0] });
      workers[0]!.emitError("late synchronous error");
      workers[0]!.emit({ type: "disposed", clean: true });
    });
    await expect(client.replace()).resolves.toEqual({ graceful: true });
    expect(received).toEqual([]);
    expect(workers).toHaveLength(2);
  });

  it("ignores late events from a replaced Worker generation", async () => {
    const { client, workers } = createHarness();
    const received: DuelWorkerEvent[] = [];
    client.subscribe(({ event }) => received.push(event));
    const first = workers[0]!;
    const staleHandler = first.onmessage;

    const replacement = client.replace();
    expect(first.commands.at(-1)).toEqual({ type: "dispose" });
    first.emit({ type: "disposed", clean: true });
    await expect(replacement).resolves.toEqual({ graceful: true });
    expect(first.terminated).toBe(true);
    expect(workers).toHaveLength(2);

    staleHandler?.({
      data: { type: "ready", coreVersion: [99, 99] },
    } as unknown as MessageEvent<DuelWorkerEvent>);
    expect(received).toEqual([]);
  });

  it("deduplicates concurrent replacement through one shutdown and one new Worker", async () => {
    const { client, workers } = createHarness();
    const first = workers[0]!;
    const firstReplacement = client.replace();
    const secondReplacement = client.replace();

    first.emit({ type: "disposed", clean: true });
    await expect(firstReplacement).resolves.toEqual({ graceful: true });
    await expect(secondReplacement).resolves.toEqual({ graceful: true });
    expect(
      first.commands.filter((command) => command.type === "dispose"),
    ).toHaveLength(1);
    expect(workers).toHaveLength(2);
  });

  it("distinguishes an acknowledged cleanup failure from a disposal timeout", async () => {
    const { client, workers } = createHarness();
    const received: DuelWorkerEvent[] = [];
    client.subscribe(({ event }) => received.push(event));
    const replacement = client.replace();
    workers[0]!.emit({ type: "disposed", clean: false });

    await expect(replacement).resolves.toEqual({ graceful: false });
    expect(received).not.toContainEqual(
      expect.objectContaining({
        type: "error",
        error: expect.objectContaining({ code: "worker_disposal_timeout" }),
      }),
    );
  });

  it("bounds initialization when a Worker becomes unresponsive", async () => {
    vi.useFakeTimers();
    try {
      const workers: FakeWorkerPort[] = [];
      const client = new DuelWorkerClient({
        workerFactory: () => {
          const worker = new FakeWorkerPort();
          workers.push(worker);
          return worker;
        },
        initializationTimeoutMs: 25,
        logger: { info: vi.fn(), error: vi.fn() },
      });
      const received: DuelWorkerEvent[] = [];
      client.subscribe(({ event }) => received.push(event));
      expect(client.initialize(TEST_RUNTIME_SOURCE)).toBe(true);

      await vi.advanceTimersByTimeAsync(25);
      expect(workers[0]?.terminated).toBe(true);
      expect(workers).toHaveLength(2);
      expect(received).toContainEqual({
        type: "error",
        error: {
          code: "process_timeout",
          message: "Duel Worker did not initialize within 25ms",
          recoverable: false,
        },
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("reports Worker construction failure after a store subscribes", () => {
    const client = new DuelWorkerClient({
      workerFactory: () => {
        throw new Error("Workers are blocked");
      },
      logger: { info: vi.fn(), error: vi.fn() },
    });
    const received: DuelWorkerEvent[] = [];
    client.subscribe(({ event }) => received.push(event));

    expect(client.initialize(TEST_RUNTIME_SOURCE)).toBe(false);
    expect(received).toEqual([
      {
        type: "error",
        error: {
          code: "worker_error",
          message: "Unable to create the Duel Worker: Workers are blocked",
          recoverable: false,
        },
      },
    ]);
  });

  it("emits a failed start command under the store's current context", () => {
    const { client, workers } = createHarness();
    const received: Array<{
      readonly sessionGeneration: number;
      readonly event: DuelWorkerEvent;
    }> = [];
    client.subscribe(({ context, event }) =>
      received.push({ sessionGeneration: context.sessionGeneration, event }),
    );
    const worker = workers[0]!;
    client.initialize(TEST_RUNTIME_SOURCE);
    worker.emit({ type: "ready", coreVersion: [11, 0] });
    worker.postError = new Error("post failed");

    expect(
      client.startDuel(
        duelId("mvp-preset-v1"),
        { kind: "preset", deckId: "chapter-one-starter" },
        { kind: "preset", deckId: "chapter-one-practice" },
      ),
    ).toBeNull();
    expect(received.at(-1)).toMatchObject({
      sessionGeneration: 0,
      event: { type: "error", error: { code: "worker_error" } },
    });
  });

  it("transfers each fresh WASM buffer once and reloads the same snapshot after replacement", async () => {
    const { client, workers } = createHarness();
    const loaded: ArrayBuffer[] = [];
    const source = {
      async load(signal: AbortSignal) {
        signal.throwIfAborted();
        const wasmBinary = TEST_RUNTIME_INPUT.wasmBinary.slice(0);
        loaded.push(wasmBinary);
        return { ...TEST_RUNTIME_INPUT, wasmBinary };
      },
    };

    expect(client.initialize(source)).toBe(true);
    await vi.waitFor(() => expect(workers[0]!.commands).toHaveLength(1));
    expect(loaded[0]?.byteLength).toBe(0);
    // Transfers both the WASM ArrayBuffer and the packed runtime payload zero-copy.
    expect(workers[0]!.transfers[0]).toHaveLength(2);
    workers[0]!.emit({
      type: "ready",
      coreVersion: [11, 0],
      snapshotId: snapshotId(TEST_RUNTIME_INPUT.snapshotId),
    });

    const replacement = client.replace();
    workers[0]!.emit({ type: "disposed", clean: true });
    await expect(replacement).resolves.toEqual({ graceful: true });
    expect(client.initialize(source)).toBe(true);
    await vi.waitFor(() => expect(workers[1]!.commands).toHaveLength(1));
    expect(loaded).toHaveLength(2);
    expect(loaded[1]?.byteLength).toBe(0);
    expect(workers[1]!.commands[0]).toMatchObject({
      type: "initialize",
      runtime: { snapshotId: TEST_RUNTIME_INPUT.snapshotId },
    });
  });

  it("aborts a pending source load and suppresses its late initialize", async () => {
    const { client, workers } = createHarness();
    const pending = Promise.withResolvers<typeof TEST_RUNTIME_INPUT>();
    const observedSignals: AbortSignal[] = [];
    const source = {
      load(signal: AbortSignal) {
        observedSignals.push(signal);
        return pending.promise;
      },
    };
    expect(client.initialize(source)).toBe(true);

    const replacement = client.replace();
    expect(observedSignals[0]?.aborted).toBe(true);
    workers[0]!.emit({ type: "disposed", clean: true });
    await replacement;
    pending.resolve(TEST_RUNTIME_INPUT);
    await Promise.resolve();
    await Promise.resolve();

    expect(workers[0]!.commands).toEqual([{ type: "dispose" }]);
    expect(workers[1]!.commands).toEqual([]);
  });

  it("surfaces source read failure as APP_REQUIRED_INPUT_FAILED", async () => {
    const { client } = createHarness();
    const received: DuelWorkerEvent[] = [];
    client.subscribe(({ event }) => received.push(event));
    client.initialize({
      load: async () => {
        throw new Error("CONTENT_MISSING");
      },
    });
    await vi.waitFor(() =>
      expect(received).toContainEqual({
        type: "error",
        error: {
          code: "worker_error",
          message: "APP_REQUIRED_INPUT_FAILED",
          recoverable: false,
        },
      }),
    );
  });

  it("bounds graceful disposal, reports the timeout, and replaces the Worker", async () => {
    vi.useFakeTimers();
    try {
      const { client, workers } = createHarness(25);
      const received: DuelWorkerEvent[] = [];
      client.subscribe(({ event }) => received.push(event));
      const first = workers[0]!;

      const replacement = client.replace();
      await vi.advanceTimersByTimeAsync(25);
      await expect(replacement).resolves.toEqual({ graceful: false });
      expect(first.terminated).toBe(true);
      expect(workers).toHaveLength(2);
      expect(received).toContainEqual({
        type: "error",
        error: {
          code: "worker_disposal_timeout",
          message: "Duel Worker did not acknowledge disposal within 25ms",
          recoverable: false,
        },
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    ["error", "worker_error"],
    ["messageerror", "worker_message_error"],
    ["exit", "worker_unexpected_exit"],
    ["invalid", "invalid_worker_event"],
  ] as const)(
    "turns a Worker %s into a typed error and installs a replacement",
    (failure, expectedCode) => {
      const { client, workers } = createHarness();
      const received: DuelWorkerEvent[] = [];
      client.subscribe(({ event }) => received.push(event));
      const first = workers[0]!;

      switch (failure) {
        case "error":
          first.emitError("Worker script crashed");
          break;
        case "messageerror":
          first.emitMessageError();
          break;
        case "exit":
          first.emitExit();
          break;
        case "invalid":
          first.emitRaw({ type: "ready", coreVersion: "wrong" });
          break;
      }

      expect(first.terminated).toBe(true);
      expect(workers).toHaveLength(2);
      expect(received.at(-1)).toMatchObject({
        type: "error",
        error: { code: expectedCode, recoverable: false },
      });
    },
  );

  it("reuses the warm Worker across normal restart and reset without replacing it", async () => {
    const { client, workers } = createHarness();
    const store = createDuelStore(client, TEST_RUNTIME_SOURCE);
    let latestState: {
      context: { workerGeneration: number; sessionGeneration: number };
      status: string;
      duelLog: readonly unknown[];
      presentationEvents: readonly unknown[];
      result: unknown;
    } | null = null;
    const unsubscribe = store.subscribe((state) => {
      latestState = state;
    });

    try {
      expect(store.initialize()).toBe(true);
      await vi.waitFor(() => expect(workers[0]!.commands).toHaveLength(1));
      workers[0]!.emit({ type: "ready", coreVersion: [11, 0] });

      expect(
        store.start(
          preset("chapter-one-starter"),
          preset("chapter-one-practice"),
        ),
      ).toBe(true);
      workers[0]!.emit({
        type: "event",
        eventSequence: 1,
        event: { type: "duelStarted" },
      });
      workers[0]!.emit({
        type: "result",
        result: { type: "surrendered", winner: 1, loser: 0 },
      });
      expect(latestState).toMatchObject({
        status: "completed",
        context: { workerGeneration: 1, sessionGeneration: 1 },
      });
      expect(client.canReuse).toBe(true);

      // Normal post-duel restart reuses Worker #1 with sessionGeneration 2.
      await expect(store.restart()).resolves.toBe(true);
      expect(workers).toHaveLength(1);
      expect(workers[0]!.terminated).toBe(false);
      expect(
        workers[0]!.commands.filter(({ type }) => type === "initialize"),
      ).toHaveLength(1);
      expect(
        workers[0]!.commands.filter(({ type }) => type === "dispose"),
      ).toHaveLength(0);
      expect(
        workers[0]!.commands.filter(({ type }) => type === "startDuel"),
      ).toHaveLength(2);
      expect(latestState).toMatchObject({
        status: "active",
        context: { workerGeneration: 1, sessionGeneration: 2 },
        duelLog: [],
        presentationEvents: [],
        result: null,
      });

      // Normal post-duel reset returns to idle on the same warm Worker.
      workers[0]!.emit({
        type: "result",
        result: { type: "completed", winner: 0, loser: 1, reason: 1 },
      });
      await expect(store.reset()).resolves.toBe(true);
      expect(workers).toHaveLength(1);
      expect(latestState).toMatchObject({
        status: "idle",
        context: { workerGeneration: 1, sessionGeneration: 3 },
        result: null,
      });
      expect(client.requestDiagnostics()).toBe(false);
      expect(client.restore()).toBe(false);

      // Starting another duel from idle still reuses Worker #1.
      expect(
        store.start(
          preset("chapter-one-practice"),
          preset("chapter-one-starter"),
        ),
      ).toBe(true);
      expect(workers).toHaveLength(1);
      expect(latestState).toMatchObject({
        status: "active",
        context: { workerGeneration: 1, sessionGeneration: 4 },
      });
    } finally {
      unsubscribe();
      const disposal = store.destroy();
      workers[0]!.emit({ type: "disposed", clean: true });
      await disposal;
    }
  });

  it("replaces the Worker on crash or unclean disposal and recovers cleanly via retry", async () => {
    const { client, workers } = createHarness();
    const store = createDuelStore(client, TEST_RUNTIME_SOURCE);
    let latestStatus = "";
    const unsubscribe = store.subscribe((state) => {
      latestStatus = state.status;
    });
    try {
      store.initialize();
      await vi.waitFor(() => expect(workers[0]!.commands).toHaveLength(1));
      workers[0]!.emit({ type: "ready", coreVersion: [11, 0] });
      store.start(
        preset("chapter-one-starter"),
        preset("chapter-one-practice"),
      );

      // Unhandled Worker crash terminates Worker #1 and spawns replacement Worker #2.
      workers[0]!.emitError("Simulated fatal worker crash");
      expect(workers[0]!.terminated).toBe(true);
      expect(workers).toHaveLength(2);
      expect(latestStatus).toBe("failed");
      expect(client.canReuse).toBe(false);
      expect(client.needsInitialize).toBe(true);

      // retry() initializes the already-spawned replacement Worker #2 without
      // wasting a third Worker spawn, then replays the last started pair on ready.
      await expect(store.retry()).resolves.toBe(true);
      expect(workers).toHaveLength(2);
      await vi.waitFor(() => expect(workers[1]!.commands).toHaveLength(1));
      expect(workers[1]!.commands[0]?.type).toBe("initialize");
      workers[1]!.emit({ type: "ready", coreVersion: [11, 0] });
      expect(workers[1]!.commands[1]?.type).toBe("startDuel");
      expect(latestStatus).toBe("active");

      // Unclean disposal (replacementRequired) also replaces Worker #2 cleanly.
      workers[1]!.emit({
        type: "error",
        error: {
          code: "engine_error",
          message: "cleanup uncertain",
          recoverable: false,
        },
      });
      workers[1]!.emit({ type: "disposed", clean: false });
      expect(workers[1]!.terminated).toBe(true);
      expect(workers).toHaveLength(3);
      expect(client.canReuse).toBe(false);
      expect(client.needsInitialize).toBe(true);

      await expect(store.retry()).resolves.toBe(true);
      expect(workers).toHaveLength(3);
      await vi.waitFor(() => expect(workers[2]!.commands).toHaveLength(1));
      workers[2]!.emit({ type: "ready", coreVersion: [11, 0] });
      expect(workers[2]!.commands[1]?.type).toBe("startDuel");
      expect(latestStatus).toBe("active");
    } finally {
      unsubscribe();
      const disposal = store.destroy();
      workers.at(-1)!.emit({ type: "disposed", clean: true });
      await disposal;
    }
  });
});

describe("bot host bridge lifecycle", () => {
  it("relays native requests and closes a session opened after disposal", async () => {
    let finish!: (value: string) => void;
    const host = vi
      .spyOn(packageHost, "botHostCall")
      .mockImplementation(async (call) => {
        if (call.method === "nativeOpen")
          return new Promise<string>((resolve) => {
            finish = resolve;
          });
        return null;
      });
    const { client, workers } = createHarness(1);
    try {
      workers[0]!.emitRaw({
        type: "botHostCall",
        id: 7,
        method: "nativeOpen",
        payload: { digest: "test" },
      });
      await vi.waitFor(() => expect(host).toHaveBeenCalled());
      await client.dispose();
      finish("late-session");
      await vi.waitFor(() =>
        expect(host).toHaveBeenCalledWith({
          method: "nativeClose",
          payload: { session: "late-session" },
        }),
      );
    } finally {
      host.mockRestore();
      await client.dispose();
    }
  });
});
