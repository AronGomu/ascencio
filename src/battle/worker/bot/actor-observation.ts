import {
  eventDetails,
  eventDetailsNeedsState,
  eventDetailsWithoutState,
  observedEventName,
  isPromptMessage,
  type BotObservedEvent,
} from "./observed-events.ts";
import type {
  PlayerIndex,
  PublicChainLink,
  PublicDuelState,
  PublicCard,
  PublicPlayerState,
} from "../../duel/contracts/public-duel-state.ts";
import type { SnapshotId } from "../../duel/contracts/ids.ts";
import type { ActiveDuelDependencies } from "../assets/active-duel-dependencies.ts";
import {
  DuelStateProjector,
  type ProjectionReconciliationRequest,
} from "../projection/DuelStateProjector.ts";
import type {
  EngineMessage,
  EngineCardQuery,
} from "../engine/OcgCoreAdapter.ts";
import type { DuelSession } from "../engine/DuelSession.ts";
import { EngineLocation, EngineQueryFlag } from "../engine/engine-constants.ts";

const EMPTY_FROZEN_ARRAY: readonly never[] = Object.freeze([]);
const permittedPlayers = new WeakMap<
  PublicPlayerState,
  [PublicPlayerState | undefined, PublicPlayerState | undefined]
>();
const permittedActors = new WeakMap<PublicDuelState, PlayerIndex>();

/** True when `state` is already an actor-filtered, 100% deep-frozen projection. */
export function isPermittedState(state: PublicDuelState): boolean {
  return permittedActors.has(state);
}

function freezeCardIfNeeded(value: PublicCard): PublicCard {
  if (
    Object.isFrozen(value) &&
    Object.isFrozen(value.counters) &&
    Object.isFrozen(value.overlayMaterials) &&
    value.counters.every((c) => Object.isFrozen(c)) &&
    value.overlayMaterials.every((m) => Object.isFrozen(m))
  ) {
    return value;
  }
  return Object.freeze({
    ...value,
    counters:
      value.counters.length === 0
        ? EMPTY_FROZEN_ARRAY
        : Object.freeze(
            value.counters.map((c) =>
              Object.isFrozen(c) ? c : Object.freeze({ ...c }),
            ),
          ),
    overlayMaterials:
      value.overlayMaterials.length === 0
        ? EMPTY_FROZEN_ARRAY
        : Object.freeze(
            value.overlayMaterials.map((m) =>
              Object.isFrozen(m) ? m : Object.freeze({ ...m }),
            ),
          ),
  });
}

function redactCard(value: PublicCard, own: boolean): PublicCard {
  if (
    own ||
    ((value.code === undefined || value.faceUp) &&
      value.overlayMaterials.every((m) => m.identityVisible))
  ) {
    return freezeCardIfNeeded(value);
  }
  const { code, ...rest } = value;
  const counters =
    value.counters.length === 0
      ? EMPTY_FROZEN_ARRAY
      : Object.isFrozen(value.counters) &&
          value.counters.every((c) => Object.isFrozen(c))
        ? value.counters
        : Object.freeze(
            value.counters.map((c) =>
              Object.isFrozen(c) ? c : Object.freeze({ ...c }),
            ),
          );
  const overlayMaterials =
    value.overlayMaterials.length === 0
      ? EMPTY_FROZEN_ARRAY
      : Object.freeze(
          value.overlayMaterials.map((material) => {
            if (own || material.identityVisible) {
              return Object.isFrozen(material)
                ? material
                : Object.freeze({ ...material });
            }
            return Object.freeze({
              sequence: material.sequence,
              identityVisible: material.identityVisible,
              instanceId: `concealed-${value.instanceId}-${material.sequence}`,
            });
          }),
        );
  return Object.freeze({
    ...rest,
    ...(own || value.faceUp ? { ...(code === undefined ? {} : { code }) } : {}),
    counters,
    overlayMaterials,
  }) as PublicCard;
}

function filterZone(
  cards: readonly PublicCard[],
  own: boolean,
): readonly PublicCard[] {
  if (cards.length === 0) return EMPTY_FROZEN_ARRAY;
  let changed = !Object.isFrozen(cards);
  let out: PublicCard[] | undefined;
  for (let i = 0; i < cards.length; i += 1) {
    const original = cards[i]!;
    const mapped = redactCard(original, own);
    if (mapped !== original) {
      if (out === undefined) out = cards.slice(0, i);
      out.push(mapped);
      changed = true;
    } else if (out !== undefined) {
      out.push(mapped);
    }
  }
  if (!changed) return cards;
  return Object.freeze(out ?? [...cards]);
}

function filterExtraDeck(
  cards: readonly PublicCard[],
  own: boolean,
): readonly PublicCard[] {
  if (cards.length === 0) return EMPTY_FROZEN_ARRAY;
  if (own) return filterZone(cards, true);
  let changed = !Object.isFrozen(cards);
  let out: PublicCard[] | undefined;
  for (let i = 0; i < cards.length; i += 1) {
    const original = cards[i]!;
    if (!original.faceUp) {
      if (out === undefined) out = cards.slice(0, i);
      changed = true;
      continue;
    }
    const mapped = redactCard(original, false);
    if (mapped !== original) {
      if (out === undefined) out = cards.slice(0, i);
      out.push(mapped);
      changed = true;
    } else if (out !== undefined) {
      out.push(mapped);
    }
  }
  if (!changed) return cards;
  if (out !== undefined && out.length === 0) return EMPTY_FROZEN_ARRAY;
  return Object.freeze(out ?? [...cards]);
}

function filterChain(
  chain: readonly PublicChainLink[],
): readonly PublicChainLink[] {
  if (chain.length === 0) return EMPTY_FROZEN_ARRAY;
  let changed = !Object.isFrozen(chain);
  let out: PublicChainLink[] | undefined;
  for (let i = 0; i < chain.length; i += 1) {
    const link = chain[i]!;
    let mapped: PublicChainLink;
    if (link.sourceIdentityVisible) {
      const targetsFrozen =
        link.targets === undefined ||
        (Object.isFrozen(link.targets) &&
          link.targets.every((t) => Object.isFrozen(t)));
      mapped =
        Object.isFrozen(link) && targetsFrozen
          ? link
          : Object.freeze({
              ...link,
              ...(link.targets === undefined
                ? {}
                : {
                    targets:
                      link.targets.length === 0
                        ? EMPTY_FROZEN_ARRAY
                        : Object.freeze(
                            link.targets.map((t) =>
                              Object.isFrozen(t) ? t : Object.freeze({ ...t }),
                            ),
                          ),
                  }),
            });
    } else {
      const rest = { ...link };
      delete rest.sourceCard;
      delete rest.sourceInstanceId;
      delete rest.description;
      mapped = Object.freeze({
        ...rest,
        label: "Concealed effect",
        ...(rest.targets === undefined
          ? {}
          : {
              targets:
                rest.targets.length === 0
                  ? EMPTY_FROZEN_ARRAY
                  : Object.isFrozen(rest.targets) &&
                      rest.targets.every((t) => Object.isFrozen(t))
                    ? rest.targets
                    : Object.freeze(
                        rest.targets.map((t) =>
                          Object.isFrozen(t) ? t : Object.freeze({ ...t }),
                        ),
                      ),
            }),
      });
    }
    if (mapped !== link) {
      if (out === undefined) out = chain.slice(0, i);
      out.push(mapped);
      changed = true;
    } else if (out !== undefined) {
      out.push(mapped);
    }
  }
  if (!changed) return chain;
  return Object.freeze(out ?? [...chain]);
}

/** Removes UI-only concealed codes before observations cross the bot boundary. */
export function permittedState(
  state: PublicDuelState,
  actor: PlayerIndex,
): PublicDuelState {
  if (permittedActors.get(state) === actor) return state;
  const result = state;
  const filterPlayer = (player: PublicPlayerState): PublicPlayerState => {
    const cache = permittedPlayers.get(player);
    const cached = cache?.[actor];
    if (cached !== undefined) return cached;
    const own = player.player === actor;
    const hand = own ? filterZone(player.hand, true) : EMPTY_FROZEN_ARRAY;
    const deck = filterZone(player.deck, false);
    const extraDeck = filterExtraDeck(player.extraDeck, own);
    const monsters = filterZone(player.monsters, own);
    const spellsAndTraps = filterZone(player.spellsAndTraps, own);
    const graveyard = filterZone(player.graveyard, true);
    const banished = filterZone(player.banished, own);
    const filtered =
      Object.isFrozen(player) &&
      hand === player.hand &&
      deck === player.deck &&
      extraDeck === player.extraDeck &&
      monsters === player.monsters &&
      spellsAndTraps === player.spellsAndTraps &&
      graveyard === player.graveyard &&
      banished === player.banished
        ? player
        : Object.freeze({
            ...player,
            hand,
            deck,
            extraDeck,
            monsters,
            spellsAndTraps,
            graveyard,
            banished,
          });
    if (cache !== undefined) {
      cache[actor] = filtered;
    } else {
      const tuple: [
        PublicPlayerState | undefined,
        PublicPlayerState | undefined,
      ] = [undefined, undefined];
      tuple[actor] = filtered;
      permittedPlayers.set(player, tuple);
    }
    return filtered;
  };
  const p0 = filterPlayer(result.players[0]);
  const p1 = filterPlayer(result.players[1]);
  const chain = filterChain(result.chain);
  const layout = Object.isFrozen(result.layout)
    ? result.layout
    : Object.freeze({ ...result.layout });
  const players =
    Object.isFrozen(result.players) &&
    p0 === result.players[0] &&
    p1 === result.players[1]
      ? result.players
      : (Object.freeze([p0, p1]) as unknown as PublicDuelState["players"]);
  const permitted: PublicDuelState =
    Object.isFrozen(result) &&
    layout === result.layout &&
    chain === result.chain &&
    players === result.players
      ? result
      : Object.freeze({
          ...result,
          layout,
          chain,
          players,
        });
  permittedActors.set(permitted, actor);
  return permitted;
}
export class ActorObservation {
  readonly projector: DuelStateProjector;
  #cachedState: PublicDuelState | undefined;
  #pendingEvents: BotObservedEvent[] = [];
  #reconciliations = new Map<string, ProjectionReconciliationRequest>();
  readonly actor: PlayerIndex;
  readonly session: DuelSession;
  constructor(
    actor: PlayerIndex,
    session: DuelSession,
    dependencies: ActiveDuelDependencies,
    snapshot: SnapshotId,
    counts: readonly [number, number],
    extras: readonly [number, number],
    mr5: boolean,
  ) {
    this.actor = actor;
    this.session = session;
    this.projector = new DuelStateProjector(
      snapshot,
      counts,
      extras,
      { extraMonsterZones: mr5 },
      [session.initialExtraDeckOrder(0), session.initialExtraDeckOrder(1)],
      dependencies,
      actor,
    );
  }
  apply(message: EngineMessage) {
    this.#cachedState = undefined;
    const update = this.projector.apply(message);
    for (const request of update.reconciliationRequests) {
      const key =
        request.type === "extraDeck"
          ? `extra:${request.player}`
          : `${request.type}:${request.controller}:${request.location}:${request.sequence}`;
      this.#reconciliations.set(key, request);
    }
    if (update.reconciliationFailure)
      throw new Error(`Projection failed: ${update.reconciliationFailure}`);
    let observed: BotObservedEvent | undefined;
    if (!isPromptMessage(message.type)) {
      if (this.#pendingEvents.length >= 100000)
        throw new Error(
          "observation_limit: pending event history exceeds limit",
        );
      const extra = eventDetailsNeedsState(message)
        ? eventDetails(message, this.snapshot(), this.actor)
        : eventDetailsWithoutState(message, this.actor);
      const details =
        extra.length === 0
          ? update.events.length === 0
            ? EMPTY_FROZEN_ARRAY
            : update.events
          : update.events.length === 0
            ? extra
            : [...update.events, ...extra];
      observed = {
        event: observedEventName(message.type),
        turn: this.projector.turn,
        phase: this.projector.phase,
        details,
      };
      this.#pendingEvents.push(observed);
    }
    return { ...update, observed };
  }
  reconcile(): void {
    // The same authoritative reconciliation requests drive the actual runtime
    // and evaluation. Unchanged zones do not need to be queried or rebuilt.
    if (this.#reconciliations.size === 0) return;
    this.#cachedState = undefined;
    for (const request of this.#reconciliations.values()) {
      if (request.type === "extraDeck") {
        const player = request.player;
        const records = this.session.queryLocation({
          controller: player,
          location: EngineLocation.EXTRA,
          flags: (EngineQueryFlag.CODE |
            EngineQueryFlag.POSITION |
            EngineQueryFlag.OWNER |
            EngineQueryFlag.IS_PUBLIC |
            EngineQueryFlag.IS_HIDDEN) as EngineCardQuery["flags"],
        });
        this.projector.reconcileExtraDeck(
          player,
          records
            .filter((v) => v !== null)
            .map((v) => {
              if (
                v.position === undefined ||
                v.owner !== player ||
                typeof v.isPublic !== "boolean" ||
                typeof v.isHidden !== "boolean"
              )
                throw new Error("Malformed Extra Deck query");
              return {
                ...(v.code === undefined ? {} : { code: v.code }),
                position: v.position,
                owner: player,
                isPublic: v.isPublic,
                isHidden: v.isHidden,
              };
            }),
        );
      } else {
        if (
          !this.projector.hasFieldCard(
            request.controller,
            request.location,
            request.sequence,
          )
        )
          continue;
        const materials = request.type === "overlayMaterials";
        const queried = this.session.queryCard({
          controller: request.controller,
          location: request.location as EngineCardQuery["location"],
          sequence: request.sequence,
          overlaySequence: 0,
          flags: materials
            ? EngineQueryFlag.OVERLAY_CARD
            : EngineQueryFlag.COUNTERS,
        });
        if (
          !queried ||
          (materials
            ? !Array.isArray(queried.overlayCards)
            : queried.counters === undefined)
        )
          throw new Error("Malformed field reconciliation query");
        if (materials)
          this.projector.reconcileOverlayMaterials(
            request,
            queried.overlayCards!.map((code) => ({ code })),
          );
        else
          this.projector.reconcileCounters(
            request,
            Object.entries(queried.counters!).map(([type, count]) => ({
              type: Number(type),
              count,
            })),
          );
      }
    }
    this.#reconciliations.clear();
  }
  snapshot(): PublicDuelState {
    return (this.#cachedState ??= permittedState(
      this.projector.snapshot(),
      this.actor,
    ));
  }
  takeEvents(): readonly BotObservedEvent[] {
    const events = this.#pendingEvents;
    this.#pendingEvents = [];
    return events;
  }
  checkpoint() {
    return {
      projection: this.projector.checkpoint(),
      events: [...this.#pendingEvents],
      reconciliations: [...this.#reconciliations],
    };
  }
  restore(checkpoint: ReturnType<ActorObservation["checkpoint"]>): void {
    this.projector.restore(checkpoint.projection);
    this.#pendingEvents = [...checkpoint.events];
    this.#reconciliations = new Map(checkpoint.reconciliations);
    this.#cachedState = undefined;
  }
}
