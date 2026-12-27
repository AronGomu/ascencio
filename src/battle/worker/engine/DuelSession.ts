import { duelOperationError } from "../../duel/contracts/duel-error.ts";
import type { CardCode } from "../../duel/contracts/ids.ts";
import type { ParsedDeck } from "../../duel/presets/deck-parser.ts";
import type { EngineMasterRule } from "../../duel/presets/duel-rules-profile.ts";
import {
  normalizeRequestedScriptName,
  type ActiveDuelDependencies,
} from "../assets/active-duel-dependencies.ts";
import {
  EngineDuelFlag,
  EngineLocation,
  EnginePosition,
  EngineProcess,
} from "./engine-constants.ts";
import type {
  EngineDuelHandle,
  EngineMessage,
  EngineNewCard,
  EngineResponse,
  EngineCardQuery,
  EngineCardQueryResult,
  EngineLocationQuery,
  EngineLocationQueryResult,
  OcgCoreAdapter,
} from "./OcgCoreAdapter.ts";
import {
  createProductionSeed,
  validateProgrammedSeed,
  type DuelSeed,
} from "./duel-seed.ts";

export interface CoreStartupScript {
  readonly name: string;
  readonly source: string;
}

export interface ProgrammedDuelConfiguration {
  readonly mode: "programmed";
  readonly rules: EngineMasterRule;
  readonly seed: DuelSeed;
  readonly playerDeckOrder: readonly CardCode[];
  readonly opponentDeckOrder: readonly CardCode[];
  readonly playerExtraOrder?: readonly CardCode[];
  readonly opponentExtraOrder?: readonly CardCode[];
  readonly startupScripts?: readonly CoreStartupScript[];
  readonly allowFirstTurnAttack?: boolean;
}

export interface ProductionDuelConfiguration {
  readonly mode: "production";
  readonly rules: EngineMasterRule;
  /** Worker-internal seam used to create diagnostics before core startup. */
  readonly seed?: DuelSeed;
}

export type DuelConfiguration =
  ProgrammedDuelConfiguration | ProductionDuelConfiguration;

export interface DuelProcessBoundary {
  readonly status: "waiting" | "ended";
  readonly statuses: readonly number[];
  readonly messages: readonly EngineMessage[];
  readonly iterations: number;
}

export interface DuelSessionOptions {
  readonly adapter: OcgCoreAdapter;
  readonly dependencies: ActiveDuelDependencies;
  readonly playerDeck: ParsedDeck;
  readonly opponentDeck: ParsedDeck;
  readonly configuration: DuelConfiguration;
  readonly maximumProcessIterations?: number;
  /** Evaluation-only observation; never changes shuffle or engine seed. */
  readonly captureStartingOrders?: boolean;
  readonly onEngineDiagnostic?: (entry: {
    readonly type: number;
    readonly message: string;
    readonly error?: unknown;
  }) => void;
}

export class DuelSession {
  readonly seed: DuelSeed;
  readonly #adapter: OcgCoreAdapter;
  readonly #handle: EngineDuelHandle;
  readonly #releaseCallbacks: () => void;
  readonly #maximumProcessIterations: number;
  readonly #initialExtraDeckOrders: readonly [
    readonly CardCode[],
    readonly CardCode[],
  ];
  readonly #initialMainDeckOrders: CardCode[][];
  #cleanupFailed = false;
  #disposed = false;

  private constructor(
    adapter: OcgCoreAdapter,
    handle: EngineDuelHandle,
    releaseCallbacks: () => void,
    seed: DuelSeed,
    maximumProcessIterations: number,
    initialExtraDeckOrders: readonly [readonly CardCode[], readonly CardCode[]],
    initialMainDeckOrders: CardCode[][],
  ) {
    this.#initialMainDeckOrders = initialMainDeckOrders;
    this.#adapter = adapter;
    this.#handle = handle;
    this.#releaseCallbacks = releaseCallbacks;
    this.seed = seed;
    this.#maximumProcessIterations = maximumProcessIterations;
    this.#initialExtraDeckOrders = Object.freeze([
      Object.freeze([...initialExtraDeckOrders[0]]),
      Object.freeze([...initialExtraDeckOrders[1]]),
    ]);
  }

  static create(options: DuelSessionOptions): DuelSession {
    const maximumProcessIterations = options.maximumProcessIterations ?? 10_000;
    if (
      !Number.isSafeInteger(maximumProcessIterations) ||
      maximumProcessIterations <= 0
    ) {
      throw new Error(
        `Invalid process iteration limit: ${maximumProcessIterations}`,
      );
    }
    const seed =
      options.configuration.mode === "production"
        ? options.configuration.seed === undefined
          ? createProductionSeed()
          : validateProgrammedSeed(options.configuration.seed)
        : validateProgrammedSeed(options.configuration.seed);
    const missingInputs: string[] = [];
    const capturedOrders: CardCode[][] = [[], []];
    const loadedGlobalScripts = new Set<string>();
    const callbackState: DuelCallbackState = {
      cards: options.dependencies.cards,
      scripts: options.dependencies.scripts,
      missingInputs,
      captureStartingOrders: options.captureStartingOrders === true,
      capturedOrders,
      onEngineDiagnostic: options.onEngineDiagnostic,
      loadedScripts: loadedGlobalScripts,
    };
    const callbacks = createDuelCallbackBindings(callbackState);
    const handle = options.adapter.createDuel({
      flags:
        masterRuleFlag(options.configuration.rules) |
        (options.configuration.mode === "programmed"
          ? EngineDuelFlag.PSEUDO_SHUFFLE |
            (options.configuration.allowFirstTurnAttack === true
              ? EngineDuelFlag.ATTACK_FIRST_TURN
              : 0n)
          : 0n),
      seed: [...seed],
      team1: { startingLP: 8000, startingDrawCount: 5, drawCountPerTurn: 1 },
      team2: { startingLP: 8000, startingDrawCount: 5, drawCountPerTurn: 1 },
      cardReader: callbacks.cardReader,
      scriptReader: callbacks.scriptReader,
      errorHandler: callbacks.errorHandler,
    });
    if (handle === null) {
      callbacks.release();
      throw new Error("ocgcore refused to create a duel handle");
    }

    try {
      loadGlobalScripts(
        options.adapter,
        handle,
        options.dependencies.scripts,
        loadedGlobalScripts,
      );
      callbackState.loadedScripts = null;
      loadStartupScripts(
        options.adapter,
        handle,
        options.configuration.mode === "production"
          ? [
              {
                ...PRODUCTION_SHUFFLE_SCRIPT,
                source: options.captureStartingOrders
                  ? PRODUCTION_SHUFFLE_SCRIPT.source.replace(
                      "  Duel.ShuffleDeck(1)",
                      "  Duel.ShuffleDeck(1)\n" + CAPTURE_ORDER_LUA,
                    )
                  : PRODUCTION_SHUFFLE_SCRIPT.source,
              },
            ]
          : [
              ...(options.configuration.startupScripts ?? []),
              ...(options.captureStartingOrders
                ? [
                    {
                      name: "aro2_capture.lua",
                      source: PRODUCTION_SHUFFLE_SCRIPT.source.replace(
                        "  Duel.ShuffleDeck(0)\n  Duel.ShuffleDeck(1)",
                        CAPTURE_ORDER_LUA,
                      ),
                    },
                  ]
                : []),
            ],
      );
      const playerOrder =
        options.configuration.mode === "programmed"
          ? options.configuration.playerDeckOrder
          : options.playerDeck.main;
      const opponentOrder =
        options.configuration.mode === "programmed"
          ? options.configuration.opponentDeckOrder
          : options.opponentDeck.main;
      assertSameDeck(options.playerDeck.main, playerOrder, "player");
      assertSameDeck(options.opponentDeck.main, opponentOrder, "opponent");
      const extras =
        options.configuration.mode === "programmed"
          ? ([
              options.configuration.playerExtraOrder ??
                options.playerDeck.extra,
              options.configuration.opponentExtraOrder ??
                options.opponentDeck.extra,
            ] as const)
          : ([options.playerDeck.extra, options.opponentDeck.extra] as const);
      assertSameDeck(options.playerDeck.extra, extras[0], "player extra");
      assertSameDeck(options.opponentDeck.extra, extras[1], "opponent extra");
      addDeck(options.adapter, handle, 0, playerOrder, EngineLocation.DECK);
      addDeck(options.adapter, handle, 0, extras[0], EngineLocation.EXTRA);
      addDeck(options.adapter, handle, 1, opponentOrder, EngineLocation.DECK);
      addDeck(options.adapter, handle, 1, extras[1], EngineLocation.EXTRA);
      options.adapter.startDuel(handle);
      if (missingInputs.length > 0) {
        throw new Error(
          `Core requested missing dependencies: ${[...new Set(missingInputs)].join(", ")}`,
        );
      }
      return new DuelSession(
        options.adapter,
        handle,
        callbacks.release,
        seed,
        maximumProcessIterations,
        extras,
        capturedOrders,
      );
    } catch (error) {
      try {
        options.adapter.destroyDuel(handle);
      } catch (cleanupError) {
        throw new AggregateError(
          [error, cleanupError],
          "Duel creation failed and core-handle cleanup also failed",
          { cause: error },
        );
      } finally {
        callbacks.release();
      }
      throw error;
    }
  }

  processUntilBoundary(): DuelProcessBoundary {
    this.#assertActive();
    const messages: EngineMessage[] = [];
    const statuses: number[] = [];
    for (
      let iteration = 1;
      iteration <= this.#maximumProcessIterations;
      iteration += 1
    ) {
      const status = this.#adapter.process(this.#handle);
      statuses.push(status);
      messages.push(...this.#adapter.getMessages(this.#handle));
      if (status === EngineProcess.WAITING)
        return {
          status: "waiting",
          statuses: Object.freeze(statuses),
          messages,
          iterations: iteration,
        };
      if (status === EngineProcess.END)
        return {
          status: "ended",
          statuses: Object.freeze(statuses),
          messages,
          iterations: iteration,
        };
      if (status !== EngineProcess.CONTINUE)
        throw new Error(`Unknown core process status: ${status}`);
    }
    throw duelOperationError(
      "process_timeout",
      `Core exceeded ${this.#maximumProcessIterations} process iterations`,
    );
  }

  respond(response: EngineResponse): void {
    this.#assertActive();
    this.#adapter.setResponse(this.#handle, response);
  }

  queryCard(query: EngineCardQuery): EngineCardQueryResult {
    this.#assertActive();
    return this.#adapter.queryCard(this.#handle, query);
  }

  queryLocation(query: EngineLocationQuery): EngineLocationQueryResult {
    this.#assertActive();
    return this.#adapter.queryLocation(this.#handle, query);
  }

  initialMainDeckOrder(player: 0 | 1): readonly CardCode[] {
    return Object.freeze([...(this.#initialMainDeckOrders[player] ?? [])]);
  }

  initialExtraDeckOrder(player: 0 | 1): readonly CardCode[] {
    this.#assertActive();
    return this.#initialExtraDeckOrders[player];
  }

  dispose(): void {
    if (this.#disposed) return;
    this.#disposed = true;
    try {
      this.#adapter.destroyDuel(this.#handle);
    } catch (error) {
      this.#cleanupFailed = true;
      throw error;
    } finally {
      this.#releaseCallbacks();
    }
  }

  get cleanupFailed(): boolean {
    return this.#cleanupFailed;
  }

  get disposed(): boolean {
    return this.#disposed;
  }

  #assertActive(): void {
    if (this.#disposed) throw new Error("Duel session has been disposed");
  }
}

function masterRuleFlag(rules: EngineMasterRule): bigint {
  return rules === "mr3" ? EngineDuelFlag.MODE_MR3 : EngineDuelFlag.MODE_MR5;
}

const PRODUCTION_SHUFFLE_SCRIPT: CoreStartupScript = Object.freeze({
  name: "mvp_production_shuffle.lua",
  source: `local mvp_production_shuffle = Effect.GlobalEffect()
mvp_production_shuffle:SetType(EFFECT_TYPE_FIELD + EFFECT_TYPE_CONTINUOUS)
mvp_production_shuffle:SetCode(EVENT_STARTUP)
mvp_production_shuffle:SetOperation(function()
  Duel.ShuffleDeck(0)
  Duel.ShuffleDeck(1)
end)
Duel.RegisterEffect(mvp_production_shuffle, 0)`,
});

function loadStartupScripts(
  adapter: OcgCoreAdapter,
  handle: EngineDuelHandle,
  scripts: readonly CoreStartupScript[],
): void {
  const names = new Set<string>();
  for (const script of scripts) {
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]*\.lua$/.test(script.name))
      throw new Error(`Invalid startup script name: ${script.name}`);
    if (names.has(script.name))
      throw new Error(`Duplicate startup script name: ${script.name}`);
    if (script.source.trim().length === 0)
      throw new Error(`Startup script is empty: ${script.name}`);
    names.add(script.name);
    if (!adapter.loadScript(handle, script.name, script.source))
      throw new Error(`Core rejected startup script: ${script.name}`);
  }
}

interface DuelCallbackState {
  readonly cards: ActiveDuelDependencies["cards"];
  readonly scripts: ActiveDuelDependencies["scripts"];
  readonly missingInputs: string[];
  readonly captureStartingOrders: boolean;
  readonly capturedOrders: CardCode[][];
  readonly onEngineDiagnostic?: DuelSessionOptions["onEngineDiagnostic"];
  loadedScripts: Set<string> | null;
}

/**
 * Isolates callbacks registered with vendored `ocgcore-wasm` behind a single
 * nullable indirection slot. The frozen vendor binding retains each duel's
 * callback record in an internal `Map` past `destroyDuel`, so clearing
 * `active` in `release()` lets the entire per-duel closure graph (diagnostics,
 * traces, deck state) be collected without touching the vendor bundle.
 */
function createDuelCallbackBindings(active: DuelCallbackState | null) {
  return {
    cardReader: (code: number) => {
      const state = active;
      if (state === null) return null;
      const card = state.cards.get(code);
      if (card === undefined) state.missingInputs.push(`card:${code}`);
      return card ?? null;
    },
    scriptReader: (requestedName: string) => {
      const state = active;
      if (state === null) return null;
      try {
        const name = normalizeRequestedScriptName(requestedName);
        const script = state.scripts.get(name);
        if (script !== undefined) {
          state.loadedScripts?.add(name);
          return script;
        }
        const cardScript = CARD_SCRIPT_CAPTURE_PATTERN.exec(name);
        const code =
          cardScript?.[1] === undefined ? undefined : Number(cardScript[1]);
        if (
          code === 0 ||
          (code !== undefined && state.cards.has(code)) ||
          name === "proc_unofficial.lua"
        ) {
          return null;
        }
        state.missingInputs.push(`script:${name}`);
        return null;
      } catch (error) {
        state.missingInputs.push(`script:${requestedName}`);
        state.onEngineDiagnostic?.({
          type: 0,
          message: error instanceof Error ? error.message : String(error),
          error,
        });
        return null;
      }
    },
    errorHandler: (type: number, message: string) => {
      const state = active;
      if (state === null) return;
      const capture = /^ARO2_ORDER:([01]):([0-9,]*)$/.exec(message);
      if (state.captureStartingOrders && capture) {
        state.capturedOrders[Number(capture[1])] = capture[2]!
          .split(",")
          .filter(Boolean)
          .map((code) => Number(code) as CardCode);
      } else state.onEngineDiagnostic?.({ type, message });
    },
    release: (): void => {
      active = null;
    },
  };
}

const REQUIRED_FIRST_GLOBAL_SCRIPTS = ["constant.lua", "utility.lua"] as const;
const CARD_SCRIPT_PATTERN = /^c\d+\.lua$/;
const CARD_SCRIPT_CAPTURE_PATTERN = /^c(\d+)\.lua$/;
const GLOBAL_SCRIPT_NAMES_CACHE = new WeakMap<
  ReadonlyMap<string, string>,
  { readonly size: number; readonly names: readonly string[] }
>();

function remainingGlobalScriptNames(
  scripts: ReadonlyMap<string, string>,
): readonly string[] {
  const cached = GLOBAL_SCRIPT_NAMES_CACHE.get(scripts);
  if (cached !== undefined && cached.size === scripts.size) return cached.names;
  const remaining: string[] = [];
  for (const name of scripts.keys()) {
    if (
      name !== "constant.lua" &&
      name !== "utility.lua" &&
      !CARD_SCRIPT_PATTERN.test(name)
    ) {
      remaining.push(name);
    }
  }
  remaining.sort();
  const names = Object.freeze(remaining);
  GLOBAL_SCRIPT_NAMES_CACHE.set(scripts, { size: scripts.size, names });
  return names;
}

function loadGlobalScripts(
  adapter: OcgCoreAdapter,
  handle: EngineDuelHandle,
  scripts: ReadonlyMap<string, string>,
  loadedViaReader: ReadonlySet<string>,
): void {
  for (const name of REQUIRED_FIRST_GLOBAL_SCRIPTS) {
    const script = scripts.get(name);
    if (script === undefined)
      throw new Error(`Required global script is missing: ${name}`);
    if (!adapter.loadScript(handle, name, script))
      throw new Error(`Core rejected global script: ${name}`);
  }
  for (const name of remainingGlobalScriptNames(scripts)) {
    const script = scripts.get(name);
    if (script === undefined)
      throw new Error(`Required global script is missing: ${name}`);
    if (loadedViaReader.has(name)) continue;
    if (!adapter.loadScript(handle, name, script))
      throw new Error(`Core rejected global script: ${name}`);
  }
}

function addDeck(
  adapter: OcgCoreAdapter,
  handle: EngineDuelHandle,
  player: 0 | 1,
  order: readonly CardCode[],
  location: EngineNewCard["location"],
): void {
  for (let index = order.length - 1; index >= 0; index -= 1) {
    adapter.addCard(handle, {
      team: player,
      duelist: 0,
      code: order[index]!,
      controller: player,
      location,
      sequence: 0,
      position: EnginePosition.FACE_DOWN_DEFENSE,
    });
  }
}

function assertSameDeck(
  productionDeck: readonly CardCode[],
  orderedDeck: readonly CardCode[],
  label: string,
): void {
  if (productionDeck.length !== orderedDeck.length) {
    throw new Error(`Programmed ${label} deck order has the wrong card count`);
  }
  const expected = counts(productionDeck);
  const actual = counts(orderedDeck);
  if (
    expected.size !== actual.size ||
    [...expected].some(([code, count]) => actual.get(code) !== count)
  ) {
    throw new Error(
      `Programmed ${label} deck order does not match the production preset`,
    );
  }
}

function counts(cards: readonly CardCode[]): ReadonlyMap<CardCode, number> {
  const result = new Map<CardCode, number>();
  for (const card of cards) result.set(card, (result.get(card) ?? 0) + 1);
  return result;
}

const CAPTURE_ORDER_LUA = `  for p=0,1 do
    local codes={}
    local count=Duel.GetFieldGroupCount(p,LOCATION_DECK,0)
    for seq=count-1,0,-1 do
      local c=Duel.GetFieldCard(p,LOCATION_DECK,seq)
      if c then table.insert(codes,tostring(c:GetOriginalCode())) end
    end
    Debug.Message("ARO2_ORDER:"..p..":"..table.concat(codes,","))
  end`;
