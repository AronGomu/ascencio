import type { ParsedDeck } from "../../duel/presets/deck-parser.ts";
import type { PublicDuelState } from "../../duel/contracts/public-duel-state.ts";
import { isPermittedState } from "./actor-observation.ts";
import type {
  BotInstance,
  BotGameObservation,
  BotSideboardDecision,
  BotSideboardInput,
} from "./bot-contract.ts";
import { validateSideboardPair } from "./sideboard.ts";

const verifiedDeepFrozen = new WeakSet<object>();

/** Single-pass structural clone that reuses verified deep-frozen subtrees in O(1). */
function cloneFrozenAware<T>(value: T): T {
  if (value === null || typeof value !== "object") return value;
  const obj = value as object;
  if (verifiedDeepFrozen.has(obj) || isPermittedState(obj as PublicDuelState)) {
    return value;
  }
  const frozen = Object.isFrozen(obj);
  if (Array.isArray(obj)) {
    const len = obj.length;
    if (frozen) {
      let cloned: unknown[] | undefined;
      for (let i = 0; i < len; i += 1) {
        const item = obj[i];
        const next = cloneFrozenAware(item);
        if (next !== item) {
          if (cloned === undefined) cloned = obj.slice(0, i);
          cloned.push(next);
        } else if (cloned !== undefined) {
          cloned.push(next);
        }
      }
      if (cloned === undefined) {
        verifiedDeepFrozen.add(obj);
        return value;
      }
      return cloned as unknown as T;
    }
    const cloned = new Array<unknown>(len);
    for (let i = 0; i < len; i += 1) cloned[i] = cloneFrozenAware(obj[i]);
    return cloned as unknown as T;
  }

  const proto = Object.getPrototypeOf(obj);
  if (proto !== Object.prototype && proto !== null) {
    return structuredClone(value);
  }

  const keys = Object.keys(obj);
  const record = obj as Record<string, unknown>;
  if (frozen) {
    let cloned: Record<string, unknown> | undefined;
    for (let i = 0; i < keys.length; i += 1) {
      const k = keys[i]!;
      const item = record[k];
      const next = cloneFrozenAware(item);
      if (next !== item) {
        if (cloned === undefined) {
          cloned = proto === null ? Object.create(null) : {};
          for (let j = 0; j < i; j += 1) {
            const pk = keys[j]!;
            cloned![pk] = record[pk];
          }
        }
        cloned![k] = next;
      } else if (cloned !== undefined) {
        cloned[k] = next;
      }
    }
    if (cloned === undefined) {
      verifiedDeepFrozen.add(obj);
      return value;
    }
    return cloned as T;
  }

  const cloned: Record<string, unknown> =
    proto === null ? Object.create(null) : {};
  for (let i = 0; i < keys.length; i += 1) {
    const k = keys[i]!;
    cloned[k] = cloneFrozenAware(record[k]);
  }
  return cloned as T;
}

/** Copies the mutable deck arrays and reuses already deep-frozen `preSideGames` subtrees. */
export function cloneSideboardInput(
  deck: ParsedDeck,
  preSideGames: readonly [BotGameObservation, BotGameObservation],
): BotSideboardInput {
  return {
    deck: {
      main: [...deck.main],
      extra: [...deck.extra],
      side: [...deck.side],
    },
    preSideGames: cloneFrozenAware(preSideGames),
  };
}

function cloneSideboardDecision(
  result: BotSideboardDecision,
): BotSideboardDecision {
  if (
    result === null ||
    typeof result !== "object" ||
    !Array.isArray(result.exchanges) ||
    result.reason === null ||
    typeof result.reason !== "object"
  ) {
    return structuredClone(result);
  }
  return {
    reason: { ...result.reason },
    exchanges: result.exchanges.map((exchange) =>
      exchange !== null &&
      typeof exchange === "object" &&
      exchange.reason !== null &&
      typeof exchange.reason === "object"
        ? { ...exchange, reason: { ...exchange.reason } }
        : structuredClone(exchange),
    ),
  };
}

/** Shared runtime/evaluator transaction. Neither player's proposal reaches the other hook. */
export function sideboardBots(
  original: ParsedDeck,
  bots: readonly [BotInstance, BotInstance],
  histories: readonly [
    readonly [BotGameObservation, BotGameObservation],
    readonly [BotGameObservation, BotGameObservation],
  ],
  validate: (deck: ParsedDeck) => void,
  onHook?: (
    actor: 0 | 1,
    phase: "start" | "end",
    decision?: BotSideboardDecision,
  ) => void,
): {
  decks: readonly [ParsedDeck, ParsedDeck];
  decisions: readonly [BotSideboardDecision, BotSideboardDecision];
  durations: readonly [number, number];
} {
  const times: number[] = [];
  const decisions = bots.map((bot, i) => {
    onHook?.(i as 0 | 1, "start");
    const start = performance.now();
    const result = bot.sideboard(cloneSideboardInput(original, histories[i]!));
    times.push(performance.now() - start);
    onHook?.(i as 0 | 1, "end", result);
    return cloneSideboardDecision(result);
  }) as [BotSideboardDecision, BotSideboardDecision];
  const decks = validateSideboardPair(original, decisions, validate);
  return { decks, decisions, durations: [times[0]!, times[1]!] };
}
