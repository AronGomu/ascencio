import { isCardIdentityVisible } from "../../duel/card-visibility.ts";
import {
  cardCode,
  cardInstanceId,
  type CardCode,
  type CardInstanceId,
  type SnapshotId,
} from "../../duel/contracts/ids.ts";
import type { DuelPresentationEvent } from "../../duel/contracts/duel-presentation-event.ts";
import type { DuelResult } from "../../duel/contracts/duel-result.ts";
import type {
  CardPosition,
  DuelPhase,
  PlayerIndex,
  PublicCard,
  PublicChainLink,
  PublicChainOutcome,
  PublicChainPhase,
  PublicChainTarget,
  PublicCounter,
  PublicDuelState,
  PublicLocation,
  PublicOverlayMaterial,
  PublicPlayerState,
} from "../../duel/contracts/public-duel-state.ts";
import type { ActiveDuelDependencies } from "../assets/active-duel-dependencies.ts";
import {
  EngineLocation,
  EngineMessageType,
  EnginePhase,
  EnginePosition,
} from "../engine/engine-constants.ts";
import type { EngineMessage } from "../engine/OcgCoreAdapter.ts";
import { resolveEffectDescription } from "../protocol/effect-description.ts";

interface MutableOverlayMaterial {
  instanceId: CardInstanceId;
  code: CardCode;
  identityVisible: boolean;
  sequence: number;
  owner?: PlayerIndex;
}

interface MutableCounter {
  type: number;
  name: string;
  count: number;
}

interface MutableCard {
  instanceId: CardInstanceId;
  code?: CardCode;
  owner: PlayerIndex;
  controller: PlayerIndex;
  location: PublicLocation;
  sequence: number;
  displayOrder?: number;
  position: CardPosition;
  faceUp: boolean;
  counters: MutableCounter[];
  overlayMaterials: MutableOverlayMaterial[];
}

interface MutableChainLink {
  index: number;
  controller: PlayerIndex;
  sourceIdentityVisible: boolean;
  sourceInstanceId?: CardInstanceId;
  sourceCard?: CardCode;
  label: string;
  description?: string;
  phase: PublicChainPhase;
  outcome: PublicChainOutcome;
  targets?: PublicChainTarget[];
}

/* An effect that names more targets than this says nothing more to a player
   reading one prompt line, and an unbounded list is a state-size hole the
   snapshot contract would have to police. The stored list is what the message
   counts, so the cap is stated rather than silently variable. */
const MAXIMUM_CHAIN_TARGETS = 64;

interface MovedCard {
  readonly card?: CardCode;
  readonly instanceId?: CardInstanceId;
}

interface PendingPublicReveal {
  readonly controller: PlayerIndex;
  readonly location: PublicLocation;
  readonly sequence: number;
  readonly code: CardCode;
}

interface OverlayMoveUpdate {
  readonly moved: MovedCard;
  readonly failure?:
    "source_unavailable" | "destination_unavailable" | "nested_materials";
}

interface MutablePlayer {
  lifePoints: number;
  deckCount: number;
  deckReveals: Map<number, CardCode>;
  extraDeckCount: number;
  handCount: number;
  /** Monotonic source of hand `displayOrder`; never decreases within a duel. */
  handArrivals: number;
  hand: MutableCard[];
  extraDeck: MutableCard[];
  monsters: MutableCard[];
  spellsAndTraps: MutableCard[];
  graveyard: MutableCard[];
  banished: MutableCard[];
  dirtyFlags: number;
}

const EMPTY_FROZEN_ARRAY: readonly never[] = Object.freeze([]);
const DIRTY_HAND = 1 << 0;
const DIRTY_EXTRA = 1 << 1;
const DIRTY_MONSTERS = 1 << 2;
const DIRTY_SPELL_TRAP = 1 << 3;
const DIRTY_GRAVEYARD = 1 << 4;
const DIRTY_BANISHED = 1 << 5;
const DIRTY_SCALAR = 1 << 6;
const DIRTY_ALL = 0x7f;

function zoneDirtyBit(location: PublicLocation): number {
  switch (location) {
    case "hand":
      return DIRTY_HAND;
    case "extra":
      return DIRTY_EXTRA;
    case "monster":
      return DIRTY_MONSTERS;
    case "spellTrap":
    case "field":
      return DIRTY_SPELL_TRAP;
    case "graveyard":
      return DIRTY_GRAVEYARD;
    case "banished":
      return DIRTY_BANISHED;
    case "deck":
      return DIRTY_SCALAR;
  }
}

export interface EngineCardAddress {
  readonly controller: PlayerIndex;
  readonly location: number;
  readonly sequence: number;
}

export interface QueriedPublicCard {
  readonly code?: number;
  readonly owner: PlayerIndex;
  readonly position: number;
  readonly isPublic: boolean;
  readonly isHidden: boolean;
}

export interface QueriedOverlayMaterial {
  readonly code: number;
  readonly identityVisible?: boolean;
}

export interface QueriedCounter {
  readonly type: number;
  readonly count: number;
}

export type ProjectionReconciliationRequest =
  | { readonly type: "extraDeck"; readonly player: PlayerIndex }
  | ({ readonly type: "overlayMaterials" } & EngineCardAddress)
  | ({ readonly type: "counters" } & EngineCardAddress);

export interface ProjectionUpdate {
  readonly events: readonly DuelPresentationEvent[];
  readonly reconciliationRequests: readonly ProjectionReconciliationRequest[];
  readonly reconciliationFailure?: OverlayMoveUpdate["failure"];
  readonly result?: DuelResult;
}

interface ProjectionCheckpoint {
  readonly players: [MutablePlayer, MutablePlayer];
  readonly revision: number;
  readonly turn: number;
  readonly turnPlayer: PlayerIndex;
  readonly phase: DuelPhase;
  readonly chain: MutableChainLink[];
  readonly cardSequence: number;
  readonly pendingPublicReveals: Map<string, PendingPublicReveal>;
}

export class DuelStateProjector {
  readonly #viewer: PlayerIndex;
  readonly #snapshotId: SnapshotId;
  readonly #layout: PublicDuelState["layout"];
  readonly #players: [MutablePlayer, MutablePlayer];
  #validatedPlayers: readonly PublicPlayerState[] | undefined;
  #validatedCounterText = 0;
  #chainProjection: readonly PublicChainLink[] | undefined = EMPTY_FROZEN_ARRAY;
  #chainTextUnits = 0;
  #revision = 0;
  #turn = 0;
  #turnPlayer: PlayerIndex = 0;
  #phase: DuelPhase = "unknown";
  #chain: MutableChainLink[] = [];
  #cardSequence = 0;
  #pendingPublicReveals = new Map<string, PendingPublicReveal>();
  readonly #textDependencies:
    Pick<ActiveDuelDependencies, "texts" | "strings"> | undefined;

  constructor(
    snapshotId: SnapshotId,
    deckCounts: readonly [number, number],
    extraDeckCounts: readonly [number, number],
    layout: PublicDuelState["layout"],
    initialExtraDeckOrders: readonly [
      readonly CardCode[],
      readonly CardCode[],
    ] = [[], []],
    textDependencies?: Pick<ActiveDuelDependencies, "texts" | "strings">,
    viewer: PlayerIndex = 0,
  ) {
    this.#viewer = viewer;
    this.#snapshotId = snapshotId;
    /* The layout profile is chosen once at duel start; no message, checkpoint
       or restore can change it. */
    this.#layout = Object.freeze({
      extraMonsterZones: layout.extraMonsterZones,
    });
    this.#textDependencies = textDependencies;
    this.#players = [
      mutablePlayer(deckCounts[0], extraDeckCounts[0]),
      mutablePlayer(deckCounts[1], extraDeckCounts[1]),
    ];
    if (initialExtraDeckOrders[viewer].length !== extraDeckCounts[viewer])
      throw new Error("Own Extra Deck seed does not match its count");
    this.#seedOwnExtraDeck(initialExtraDeckOrders[viewer]);
  }

  get turn(): number {
    return this.#turn;
  }

  get phase(): DuelPhase {
    return this.#phase;
  }

  hasFieldCard(
    controller: PlayerIndex,
    rawLocation: number,
    sequence: number,
  ): boolean {
    const base = rawLocation & ~EngineLocation.OVERLAY;
    const player = this.#players[controller];
    const cards =
      base === EngineLocation.MONSTER ? player.monsters : player.spellsAndTraps;
    for (let i = 0; i < cards.length; i += 1) {
      if (cards[i]!.sequence === sequence) return true;
    }
    return false;
  }

  checkpoint(): ProjectionCheckpoint {
    return structuredClone({
      players: this.#players,
      revision: this.#revision,
      turn: this.#turn,
      turnPlayer: this.#turnPlayer,
      phase: this.#phase,
      chain: this.#chain,
      cardSequence: this.#cardSequence,
      pendingPublicReveals: this.#pendingPublicReveals,
    });
  }

  restore(checkpoint: ProjectionCheckpoint): void {
    const restored = structuredClone(checkpoint);
    this.#players[0] = restored.players[0];
    this.#players[1] = restored.players[1];
    this.#players[0].dirtyFlags = DIRTY_ALL;
    this.#players[1].dirtyFlags = DIRTY_ALL;
    this.#validatedPlayers = undefined;
    this.#chainProjection = undefined;
    this.#chainTextUnits = 0;
    this.#revision = restored.revision;
    this.#turn = restored.turn;
    this.#turnPlayer = restored.turnPlayer;
    this.#phase = restored.phase;
    this.#chain = restored.chain;
    this.#cardSequence = restored.cardSequence;
    this.#pendingPublicReveals = restored.pendingPublicReveals;
  }

  apply(message: EngineMessage): ProjectionUpdate {
    const events: DuelPresentationEvent[] = [];
    const reconciliationRequests: ProjectionReconciliationRequest[] = [];
    let reconciliationFailure: OverlayMoveUpdate["failure"];
    let deferRevision = false;
    let result: DuelResult | undefined;

    switch (message.type) {
      case EngineMessageType.START:
        events.push({ type: "duelStarted" });
        break;
      case EngineMessageType.NEW_TURN:
        this.#pendingPublicReveals.clear();
        this.#turn += 1;
        this.#turnPlayer = asPlayer(message.player);
        events.push({
          type: "turnStarted",
          player: this.#turnPlayer,
          turn: this.#turn,
        });
        break;
      case EngineMessageType.NEW_PHASE:
        this.#pendingPublicReveals.clear();
        this.#phase = phase(message.phase);
        events.push({ type: "phaseChanged", phase: this.#phase });
        break;
      case EngineMessageType.CONFIRM_CARDS:
        this.#recordPendingPublicReveals(message.player, message.cards);
        break;
      case EngineMessageType.CONFIRM_DECKTOP: {
        const owner = asPlayer(message.player);
        if (
          message.cards.every(
            (entry) =>
              entry.controller === owner &&
              (entry.location & ~EngineLocation.OVERLAY) ===
                EngineLocation.DECK &&
              entry.code > 0,
          )
        ) {
          this.#revealDeckTop(
            owner,
            message.cards.map((entry) => cardCode(entry.code)),
          );
        }
        break;
      }
      case EngineMessageType.DECK_TOP:
        if (message.code > 0)
          this.#revealDeckPosition(
            asPlayer(message.player),
            message.count,
            cardCode(message.code),
          );
        break;
      case EngineMessageType.SWAP_GRAVE_DECK:
        this.#pendingPublicReveals.clear();
        this.#clearDeckReveals(asPlayer(message.player));
        break;
      case EngineMessageType.REVERSE_DECK:
        this.#pendingPublicReveals.clear();
        this.#clearDeckReveals(0);
        this.#clearDeckReveals(1);
        break;
      case EngineMessageType.DRAW:
        this.#draw(asPlayer(message.player), message.drawn);
        this.#shiftDeckRevealsAfterDraw(
          asPlayer(message.player),
          message.drawn.length,
        );
        events.push({
          type: "cardDrawn",
          player: asPlayer(message.player),
          count: message.drawn.length,
        });
        break;
      case EngineMessageType.SHUFFLE_DECK:
      case EngineMessageType.SHUFFLE_HAND: {
        const player = asPlayer(message.player);
        if (message.type === EngineMessageType.SHUFFLE_HAND)
          this.#shuffleHand(player, message.cards);
        else {
          this.#clearPendingPublicReveals(player, "deck");
          this.#clearDeckReveals(player);
        }
        events.push({
          type: "cardsShuffled",
          player,
          location:
            message.type === EngineMessageType.SHUFFLE_DECK ? "deck" : "hand",
        });
        break;
      }
      case EngineMessageType.SHUFFLE_SET_CARD:
        this.#shuffleSetCards(message.cards);
        break;
      case EngineMessageType.SWAP: {
        // MSG_SWAP carries the two pre-swap addresses. Both occupied slots must
        // be detached before insertion; sequential MOVE would collide with one.
        const addresses = [message.card1, message.card2] as const;
        const locations = addresses.map((a) => engineLocation(a.location));
        const cards = addresses.map((a, i) =>
          findPublicCard(
            this.#players[a.controller],
            locations[i]!,
            a.sequence,
          ),
        );
        if (
          addresses.some((a) => isOverlayAddress(a)) ||
          locations.some((location) => !isFixedLocation(location)) ||
          !cards[0] ||
          !cards[1] ||
          cards[0] === cards[1]
        )
          throw new Error("SWAP requires two distinct occupied field slots");
        for (const [i, address] of addresses.entries())
          removePublicCard(
            this.#players[address.controller],
            locations[i]!,
            address.sequence,
          );
        for (const [i, source] of addresses.entries()) {
          const destination = addresses[1 - i]!;
          const card = cards[i]!;
          const location = locations[1 - i]!;
          // Battle position belongs to the card, not the destination slot.
          card.controller = destination.controller;
          card.location = location;
          card.sequence = destination.sequence;
          card.position = enginePosition(source.position);
          card.faceUp = isFaceUp(source.position);
          if (
            isPublicCard(
              destination.controller,
              location,
              source.position,
              this.#viewer,
            )
          ) {
            if (source.code > 0) card.code = cardCode(source.code);
          } else {
            // Raw protocol codes are not permission to reveal a concealed card.
            delete card.code;
          }
          this.#clearPendingPublicRevealsForMove(source, destination);
          insertPublicCard(
            this.#players[destination.controller],
            location,
            destination.sequence,
            card,
          );
          events.push({
            type: "cardMoved",
            instanceId: card.instanceId,
            ...(card.code === undefined ? {} : { card: card.code }),
            from: locations[i]!,
            to: location,
          });
          reconciliationRequests.push(
            ...reconciliationRequestsForMove(source, destination),
          );
        }
        break;
      }
      case EngineMessageType.MOVE: {
        // Tokens enter/leave existence at location 0, not a public deck/pile.
        if (
          Number(message.from.location) === 0 ||
          Number(message.to.location) === 0
        ) {
          const endpoint =
            Number(message.from.location) === 0 ? message.to : message.from;
          const removing = Number(message.to.location) === 0;
          if (
            endpoint.location !== EngineLocation.MONSTER &&
            !(removing && endpoint.location === EngineLocation.SPELL_TRAP)
          )
            throw new Error(
              "Token MOVE must name a monster zone or an equipped token",
            );
          const player = this.#players[endpoint.controller];
          if (removing) {
            // A token equipped by an effect ceases to exist from the S/T zone.
            removePublicCard(
              player,
              engineLocation(endpoint.location),
              endpoint.sequence,
            );
          } else {
            if (
              findPublicCard(player, "monster", endpoint.sequence) !== undefined
            )
              throw new Error("Token MOVE destination is occupied");
            const card = this.#createCard(
              endpoint.controller,
              "monster",
              endpoint.sequence,
              endpoint.position,
              message.card,
            );
            insertPublicCard(player, "monster", endpoint.sequence, card);
          }
          break;
        }
        const overlayMove =
          isOverlayAddress(message.from) || isOverlayAddress(message.to);
        const overlayUpdate = overlayMove
          ? this.#moveOverlay(message.card, message.from, message.to)
          : undefined;
        const moved =
          overlayUpdate?.moved ??
          this.#move(message.card, message.from, message.to);
        if (overlayMove)
          this.#clearPendingPublicRevealsForMove(message.from, message.to);
        if (engineLocation(message.from.location) === "deck")
          this.#clearDeckReveals(asPlayer(message.from.controller));
        if (engineLocation(message.to.location) === "deck")
          this.#clearDeckReveals(asPlayer(message.to.controller));
        reconciliationFailure = overlayUpdate?.failure;
        reconciliationRequests.push(
          ...reconciliationRequestsForMove(message.from, message.to),
        );
        events.push({
          type: "cardMoved",
          ...(moved.card === undefined ? {} : { card: moved.card }),
          ...(moved.instanceId === undefined
            ? {}
            : { instanceId: moved.instanceId }),
          from: engineLocation(message.from.location),
          to: engineLocation(message.to.location),
        });
        break;
      }
      case EngineMessageType.SUMMONING:
        events.push({
          type: "summon",
          player: asPlayer(message.controller),
          card: cardCode(message.code),
        });
        break;
      case EngineMessageType.SPECIAL_SUMMONING:
        /* A face-down Special Summon is the one summon the core announces
           without an identity: it writes code 0 rather than naming the card it
           is about to hide. The announcement still happens, so the event is
           still emitted — with no card, like every other concealed card. */
        events.push({
          type: "specialSummon",
          player: asPlayer(message.controller),
          ...(message.code === 0 ? {} : { card: cardCode(message.code) }),
        });
        break;
      case EngineMessageType.FLIP_SUMMONING:
        events.push({
          type: "flipSummon",
          player: asPlayer(message.controller),
          card: cardCode(message.code),
        });
        break;
      case EngineMessageType.SET: {
        const player = asPlayer(message.controller);
        events.push({
          type: "set",
          player,
          ...(player === this.#viewer ? { card: cardCode(message.code) } : {}),
        });
        break;
      }
      case EngineMessageType.POSITION_CHANGE: {
        const position = enginePosition(message.position);
        this.#changePosition(
          message.code,
          message.controller,
          message.location,
          message.sequence,
          message.position,
        );
        events.push({
          type: "positionChanged",
          ...(message.controller === this.#viewer || isFaceUp(message.position)
            ? { card: cardCode(message.code) }
            : {}),
          position,
        });
        break;
      }
      case EngineMessageType.ATTACK:
        events.push({
          type: "attack",
          player: asPlayer(message.card.controller),
          direct: message.target === null,
        });
        break;
      case EngineMessageType.DAMAGE: {
        const player = asPlayer(message.player);
        this.#players[player].lifePoints = Math.max(
          0,
          this.#players[player].lifePoints - message.amount,
        );
        this.#players[player].dirtyFlags |= DIRTY_SCALAR;
        events.push({
          type: "damage",
          player,
          amount: message.amount,
        });
        break;
      }
      case EngineMessageType.PAY_LIFE_POINTS: {
        const player = asPlayer(message.player);
        this.#players[player].lifePoints -= message.amount;
        this.#players[player].dirtyFlags |= DIRTY_SCALAR;
        events.push({
          type: "lifePointsChanged",
          player,
          lifePoints: this.#players[player].lifePoints,
        });
        break;
      }
      case EngineMessageType.RECOVER: {
        const player = asPlayer(message.player);
        this.#players[player].lifePoints += message.amount;
        this.#players[player].dirtyFlags |= DIRTY_SCALAR;
        events.push({
          type: "recover",
          player,
          amount: message.amount,
        });
        break;
      }
      case EngineMessageType.LIFE_POINTS_UPDATE: {
        const player = asPlayer(message.player);
        this.#players[player].lifePoints = message.lp;
        this.#players[player].dirtyFlags |= DIRTY_SCALAR;
        events.push({
          type: "lifePointsChanged",
          player,
          lifePoints: message.lp,
        });
        break;
      }
      case EngineMessageType.ADD_COUNTER:
      case EngineMessageType.REMOVE_COUNTER: {
        const request = this.#updateCounter(
          message.type === EngineMessageType.ADD_COUNTER ? "add" : "remove",
          message.counter_type,
          message.controller,
          message.location,
          message.sequence,
          message.count,
        );
        if (request !== undefined) {
          reconciliationRequests.push(request);
          deferRevision = true;
        }
        break;
      }
      case EngineMessageType.CHAINING:
        this.#appendChainLink(message);
        events.push({ type: "chainChanged", size: this.#chain.length });
        break;
      case EngineMessageType.CHAINED:
        if (
          this.#requireChainLink(message.chain_size).index !==
          this.#chain.length
        )
          throw new Error("CHAINED does not reference the latest link");
        break;
      case EngineMessageType.CHAIN_SOLVING:
        this.#setChainPhase(message.chain_size, "solving");
        break;
      case EngineMessageType.CHAIN_SOLVED:
        this.#setChainPhase(message.chain_size, "solved");
        break;
      case EngineMessageType.CHAIN_NEGATED:
        this.#setChainOutcome(message.chain_size, "negated");
        break;
      case EngineMessageType.CHAIN_DISABLED:
        this.#setChainOutcome(message.chain_size, "disabled");
        break;
      case EngineMessageType.BECOME_TARGET:
        this.#appendChainTargets(message.cards);
        break;
      case EngineMessageType.CHAIN_END: {
        const hadChain = this.#chain.length > 0;
        if (hadChain) {
          this.#chain = [];
          this.#chainProjection = EMPTY_FROZEN_ARRAY;
          this.#chainTextUnits = 0;
          events.push({ type: "chainChanged", size: 0 });
        }
        break;
      }
      case EngineMessageType.HINT:
        events.push({ type: "hint", message: `System hint ${message.hint}` });
        break;
      case EngineMessageType.CARD_HINT:
        events.push({
          type: "hint",
          message: `Card hint ${message.card_hint}: ${message.description}`,
        });
        break;
      case EngineMessageType.SHOW_HINT:
        events.push({ type: "hint", message: message.hint });
        break;
      case EngineMessageType.PLAYER_HINT:
        events.push({
          type: "hint",
          message: `Player ${message.player + 1} hint ${message.player_hint}: ${message.description}`,
        });
        break;
      case EngineMessageType.WIN: {
        if (message.player === 2) {
          result = {
            type: "completed",
            winner: null,
            loser: null,
            reason: message.reason,
          };
          break;
        }
        const winner = asPlayer(message.player);
        result = {
          type: "completed",
          winner,
          loser: winner === 0 ? 1 : 0,
          reason: message.reason,
        };
        break;
      }
      case EngineMessageType.RETRY:
        throw new Error("ocgcore rejected the previous response");
      default:
        break;
    }

    this.#truncateDeckReveals(0);
    this.#truncateDeckReveals(1);
    if (reconciliationFailure === undefined && !deferRevision)
      this.#revision += 1;
    const requests = Object.freeze(reconciliationRequests);
    return result === undefined
      ? {
          events,
          reconciliationRequests: requests,
          ...(reconciliationFailure === undefined
            ? {}
            : { reconciliationFailure }),
        }
      : {
          events,
          reconciliationRequests: requests,
          ...(reconciliationFailure === undefined
            ? {}
            : { reconciliationFailure }),
          result,
        };
  }

  reconcileExtraDeck(
    player: PlayerIndex,
    records: readonly QueriedPublicCard[],
  ): void {
    const state = this.#players[player];
    const previous = state.extraDeck;
    const previousCount = state.extraDeckCount;
    const previousCardSequence = this.#cardSequence;
    try {
      if (records.length > 256)
        throw new Error("Extra Deck query exceeds physical instance limit");
      const remaining = [...state.extraDeck];
      const next: MutableCard[] = [];
      for (const [sequence, record] of records.entries()) {
        if (record.owner !== player)
          throw new Error("Extra Deck query owner does not match player");
        const position = enginePosition(record.position);
        const publicOpponentCard =
          player !== this.#viewer &&
          record.isPublic &&
          isFaceUp(record.position);
        if (player !== this.#viewer && !publicOpponentCard) continue;
        if (record.code === undefined || record.code <= 0) {
          if (player === this.#viewer)
            throw new Error("Own Extra Deck query omitted card code");
          throw new Error("Public opponent Extra Deck query omitted card code");
        }
        const code = cardCode(record.code);
        const previousIndex = remaining.findIndex((card) => card.code === code);
        const [matched] =
          previousIndex < 0 ? [] : remaining.splice(previousIndex, 1);
        next.push({
          instanceId: matched?.instanceId ?? this.#nextInstanceId(),
          code,
          owner: record.owner,
          controller: player,
          location: "extra",
          sequence,
          position,
          faceUp: isFaceUp(record.position),
          counters: matched?.counters ?? [],
          overlayMaterials: [],
        });
      }
      state.extraDeck = next;
      state.extraDeckCount = records.length;
      state.dirtyFlags |= DIRTY_EXTRA | DIRTY_SCALAR;
      this.snapshot();
    } catch (error) {
      state.extraDeck = previous;
      state.extraDeckCount = previousCount;
      state.dirtyFlags |= DIRTY_EXTRA | DIRTY_SCALAR;
      this.#cardSequence = previousCardSequence;
      throw error;
    }
  }

  /**
   * Whether a monster-zone card that can carry overlay materials still sits at
   * the address. A host that left the field during a process batch took its
   * materials with it, so the address it was named by has nothing left to
   * reconcile and the core no longer answers queries about it.
   */
  overlayHostPresent(address: EngineCardAddress): boolean {
    /* Read off the raw bits rather than decoding the location: this runs
       outside the caller's reconciliation guard, where a throw would abort the
       duel instead of skipping one request. */
    if ((address.location & ~EngineLocation.OVERLAY) !== EngineLocation.MONSTER)
      return false;
    return (
      findPublicCard(
        this.#players[address.controller],
        "monster",
        address.sequence,
      ) !== undefined
    );
  }

  reconcileOverlayMaterials(
    address: EngineCardAddress,
    records: readonly QueriedOverlayMaterial[],
  ): void {
    const player = this.#players[address.controller];
    const location = engineLocation(address.location);
    const host = findPublicCard(player, location, address.sequence);
    if (host === undefined || location !== "monster")
      throw new Error("Overlay reconciliation host is unavailable");
    const previous = host.overlayMaterials;
    const previousCardSequence = this.#cardSequence;
    try {
      if (records.length > 256)
        throw new Error("Overlay query exceeds physical instance limit");
      const remaining = [...host.overlayMaterials];
      const next: MutableOverlayMaterial[] = records.map((record, sequence) => {
        if (!Number.isSafeInteger(record.code) || record.code <= 0)
          throw new Error(
            "Overlay host query returned an invalid material code",
          );
        const code = cardCode(record.code);
        const previousIndex = remaining.findIndex(
          (material) => material.code === code,
        );
        const [matched] =
          previousIndex < 0 ? [] : remaining.splice(previousIndex, 1);
        return {
          instanceId: matched?.instanceId ?? this.#nextInstanceId(),
          code,
          identityVisible:
            record.identityVisible ??
            matched?.identityVisible ??
            address.controller === this.#viewer,
          sequence,
          ...(matched?.owner === undefined ? {} : { owner: matched.owner }),
        };
      });
      host.overlayMaterials = next;
      player.dirtyFlags |= DIRTY_MONSTERS;
      this.snapshot();
    } catch (error) {
      host.overlayMaterials = previous;
      player.dirtyFlags |= DIRTY_MONSTERS;
      this.#cardSequence = previousCardSequence;
      throw error;
    }
  }

  reconcileCounters(
    address: EngineCardAddress,
    records: readonly QueriedCounter[],
  ): void {
    const player = this.#players[address.controller];
    const location = engineLocation(address.location);
    const host = findPublicCard(player, location, address.sequence);
    if (host === undefined)
      throw new Error("Counter reconciliation host is unavailable");
    const previous = host.counters;
    const previousRevision = this.#revision;
    try {
      if (records.length > 256)
        throw new Error("Counter query exceeds per-card limit");
      let priorType = 0;
      host.counters = records.map((record) => {
        validateCounterType(record.type);
        validateCounterCount(record.count);
        if (record.type <= priorType)
          throw new Error("Counter query types are not sorted and unique");
        priorType = record.type;
        return {
          type: record.type,
          name: this.#counterName(record.type),
          count: record.count,
        };
      });
      this.#revision += 1;
      player.dirtyFlags |= zoneDirtyBit(location);
      this.snapshot();
    } catch (error) {
      host.counters = previous;
      player.dirtyFlags |= zoneDirtyBit(location);
      this.#revision = previousRevision;
      throw error;
    }
  }

  snapshot(): PublicDuelState {
    const p0 = immutablePlayer(0, this.#players[0], this.#viewer === 0);
    const p1 = immutablePlayer(1, this.#players[1], this.#viewer === 1);
    const players: [PublicPlayerState, PublicPlayerState] = [p0, p1];
    // Immutable projection identity is the validation cache key. A counter,
    // hidden identity or zone change produces a new projection and rechecks all
    // invariants. Phase-only messages reuse already validated card collections.
    const validated = this.#validatedPlayers;
    if (validated === undefined || validated[0] !== p0 || validated[1] !== p1) {
      const ids = new Set<string>();
      let instanceCount = 0;
      let counterEntries = 0;
      let counterText = 0;
      for (let pi = 0; pi < 2; pi += 1) {
        const player = players[pi]!;
        const zones = [
          player.hand,
          player.extraDeck,
          player.monsters,
          player.spellsAndTraps,
          player.graveyard,
          player.banished,
        ];
        for (let zi = 0; zi < zones.length; zi += 1) {
          const zone = zones[zi]!;
          for (let ci = 0; ci < zone.length; ci += 1) {
            const card = zone[ci]!;
            instanceCount += 1;
            if (instanceCount > 256)
              throw new Error(
                "Public state exceeds 256 physical card instances",
              );
            if (ids.has(card.instanceId))
              throw new Error("A card instance occupies multiple public zones");
            ids.add(card.instanceId);
            const materials = card.overlayMaterials;
            for (let mi = 0; mi < materials.length; mi += 1) {
              const material = materials[mi]!;
              instanceCount += 1;
              if (instanceCount > 256)
                throw new Error(
                  "Public state exceeds 256 physical card instances",
                );
              if (ids.has(material.instanceId))
                throw new Error(
                  "A card instance occupies multiple public zones",
                );
              ids.add(material.instanceId);
            }
            const counters = card.counters;
            if (counters.length > 0) {
              counterEntries += counters.length;
              if (counterEntries > 1_024)
                throw new Error("Public state exceeds 1024 counter entries");
              for (let ki = 0; ki < counters.length; ki += 1) {
                counterText += counters[ki]!.name.length;
              }
            }
          }
        }
      }
      assertConcealedOpponentIdentities(players[this.#viewer === 0 ? 1 : 0]);

      this.#validatedCounterText = counterText;
      this.#validatedPlayers = players;
    }

    let chain = this.#chainProjection;
    if (chain === undefined) {
      if (this.#chain.length === 0) {
        chain = EMPTY_FROZEN_ARRAY;
        this.#chainTextUnits = 0;
      } else {
        let chainText = 0;
        const projectedChain = new Array<PublicChainLink>(this.#chain.length);
        for (let i = 0; i < this.#chain.length; i += 1) {
          const link = this.#chain[i]!;
          chainText += link.label.length + (link.description?.length ?? 0);
          projectedChain[i] = Object.freeze({
            ...link,
            ...(link.targets === undefined
              ? {}
              : {
                  targets:
                    link.targets.length === 0
                      ? EMPTY_FROZEN_ARRAY
                      : Object.freeze([...link.targets]),
                }),
          });
        }
        chain = Object.freeze(projectedChain);
        this.#chainTextUnits = chainText;
      }
      this.#chainProjection = chain;
    }
    if (this.#validatedCounterText + this.#chainTextUnits > 262_144)
      throw new Error("Public state exceeds text limit");

    return Object.freeze({
      snapshotId: this.#snapshotId,
      revision: this.#revision,
      turn: this.#turn,
      turnPlayer: this.#turnPlayer,
      phase: this.#phase,
      layout: this.#layout,
      players: Object.freeze(players),
      chain,
    });
  }

  #recordPendingPublicReveals(
    recipient: number,
    cards: readonly {
      readonly code: number;
      readonly controller: 0 | 1;
      readonly location: number;
      readonly sequence: number;
    }[],
  ): void {
    if (recipient !== this.#viewer) return;
    for (const entry of cards) {
      if (
        !Number.isSafeInteger(entry.code) ||
        entry.code <= 0 ||
        !Number.isSafeInteger(entry.sequence) ||
        entry.sequence < 0 ||
        entry.sequence > 255 ||
        (entry.location & EngineLocation.OVERLAY) !== 0
      )
        continue;
      const controller = asPlayer(entry.controller);
      const location = engineLocation(entry.location);
      if (location === "deck") continue;
      const reveal = {
        controller,
        location,
        sequence: entry.sequence,
        code: cardCode(entry.code),
      } satisfies PendingPublicReveal;
      this.#pendingPublicReveals.set(publicRevealKey(reveal), reveal);
      const stored = findPublicCard(
        this.#players[controller],
        location,
        entry.sequence,
      );
      /* A reveal token is projector-private. Only a fixed field slot may carry
         attested knowledge into the opponent's projected state; every other
         concealed opponent zone rejects a code by contract, so there the token
         alone preserves identity through a later set. */
      if (
        stored !== undefined &&
        (controller === this.#viewer || isFixedLocation(location))
      ) {
        stored.code = reveal.code;
        this.#players[controller].dirtyFlags |= zoneDirtyBit(location);
      }
    }
  }

  #consumePendingPublicReveal(
    address: {
      readonly controller: 0 | 1;
      readonly location: number;
      readonly sequence: number;
    },
    rawCode: number,
  ): CardCode | undefined {
    const revealAddress = {
      controller: asPlayer(address.controller),
      location: engineLocation(address.location),
      sequence: address.sequence,
    };
    const key = publicRevealKey(revealAddress);
    const reveal = this.#pendingPublicReveals.get(key);
    if (reveal === undefined) return undefined;
    this.#pendingPublicReveals.delete(key);
    return reveal.code === rawCode ? reveal.code : undefined;
  }

  #clearPendingPublicReveals(
    controller: PlayerIndex,
    location: PublicLocation,
  ): void {
    for (const [key, reveal] of this.#pendingPublicReveals) {
      if (reveal.controller === controller && reveal.location === location)
        this.#pendingPublicReveals.delete(key);
    }
  }

  #clearPendingPublicRevealsForMove(
    from: {
      readonly controller: 0 | 1;
      readonly location: number;
      readonly sequence: number;
    },
    to: {
      readonly controller: 0 | 1;
      readonly location: number;
      readonly sequence: number;
    },
  ): void {
    for (const endpoint of [from, to]) {
      const controller = asPlayer(endpoint.controller);
      const location = engineLocation(endpoint.location);
      if (isFixedLocation(location)) {
        this.#pendingPublicReveals.delete(
          publicRevealKey({
            controller,
            location,
            sequence: endpoint.sequence,
          }),
        );
      } else this.#clearPendingPublicReveals(controller, location);
    }
  }

  #clearDeckReveals(player: PlayerIndex): void {
    const state = this.#players[player];
    if (state.deckReveals.size === 0) return;
    state.deckReveals.clear();
    state.dirtyFlags |= DIRTY_SCALAR;
  }

  #shiftDeckRevealsAfterDraw(player: PlayerIndex, drawn: number): void {
    const state = this.#players[player];
    if (state.deckReveals.size === 0) return;
    const next = new Map<number, CardCode>();
    for (const [offset, code] of state.deckReveals) {
      if (offset >= drawn) next.set(offset - drawn, code);
    }
    state.deckReveals = next;
    state.dirtyFlags |= DIRTY_SCALAR;
  }

  #revealDeckTop(player: PlayerIndex, codes: readonly CardCode[]): void {
    const state = this.#players[player];
    codes.forEach((code, offset) => state.deckReveals.set(offset, code));
    if (codes.length > 0) state.dirtyFlags |= DIRTY_SCALAR;
  }

  #revealDeckPosition(
    player: PlayerIndex,
    offset: number,
    code: CardCode,
  ): void {
    const state = this.#players[player];
    if (offset >= 0 && offset < state.deckCount) {
      state.deckReveals.set(offset, code);
      state.dirtyFlags |= DIRTY_SCALAR;
    }
  }

  #truncateDeckReveals(player: PlayerIndex): void {
    const state = this.#players[player];
    if (state.deckReveals.size === 0) return;
    let deleted = false;
    for (const offset of state.deckReveals.keys()) {
      if (offset < 0 || offset >= state.deckCount) {
        state.deckReveals.delete(offset);
        deleted = true;
      }
    }
    if (deleted) state.dirtyFlags |= DIRTY_SCALAR;
  }

  #draw(
    player: PlayerIndex,
    drawn: readonly { code: number; position: number }[],
  ): void {
    const state = this.#players[player];
    state.deckCount = Math.max(0, state.deckCount - drawn.length);
    for (const draw of drawn) {
      const card = this.#createCard(
        player,
        "hand",
        state.hand.length,
        draw.position,
        player === this.#viewer ? draw.code : undefined,
      );
      takeHandArrival(state, card);
      state.hand.push(card);
    }
    state.handCount = state.hand.length;
    state.dirtyFlags |= DIRTY_SCALAR | DIRTY_HAND;
  }

  #shuffleHand(player: PlayerIndex, codes: readonly number[]): void {
    this.#clearPendingPublicReveals(player, "hand");
    if (player !== this.#viewer) {
      for (const card of this.#players[player].hand) {
        this.#rotatePublicIdentity(card);
        delete card.code;
      }
      this.#players[player].dirtyFlags |= DIRTY_HAND;
      return;
    }
    const hand = this.#players[player].hand;
    if (codes.length !== hand.length) return;

    const remaining = [...hand];
    const reordered: MutableCard[] = [];
    for (const code of codes) {
      let index = remaining.findIndex((card) => card.code === code);
      if (index < 0)
        index = remaining.findIndex((card) => card.code === undefined);
      const [card] = index < 0 ? [] : remaining.splice(index, 1);
      if (card === undefined) return;
      reordered.push(card);
    }
    reordered.forEach((card, index) => {
      const code = codes[index];
      if (code !== undefined && code > 0) card.code = cardCode(code);
    });
    /* Only the engine-facing order moves. `displayOrder` rides along on each
       card, so the hand the player is looking at stays put (ADR-047). */
    hand.splice(0, hand.length, ...reordered);
    resequence(hand);
    this.#players[player].dirtyFlags |= DIRTY_HAND;
  }

  #shuffleSetCards(
    permutations: readonly {
      readonly from: {
        readonly controller: 0 | 1;
        readonly location: number;
        readonly sequence: number;
        readonly position: number;
      };
      readonly to: {
        readonly controller: 0 | 1;
        readonly location: number;
        readonly sequence: number;
        readonly position: number;
      };
    }[],
  ): void {
    const entries = permutations.map(({ from, to }) => {
      const fromAddress = {
        controller: asPlayer(from.controller),
        location: engineLocation(from.location),
        sequence: from.sequence,
      };
      const toAddress = {
        controller: asPlayer(to.controller),
        location: engineLocation(to.location),
        sequence: to.sequence,
      };
      if (
        !isFixedLocation(fromAddress.location) ||
        !isFixedLocation(toAddress.location)
      )
        throw new Error("SHUFFLE_SET_CARD endpoint is not a fixed field slot");
      const card = findPublicCard(
        this.#players[fromAddress.controller],
        fromAddress.location,
        fromAddress.sequence,
      );
      if (card === undefined)
        throw new Error("SHUFFLE_SET_CARD source slot is empty");
      return { to, fromAddress, toAddress, card };
    });
    const sourceKeys = entries.map(({ fromAddress }) =>
      publicRevealKey(fromAddress),
    );
    if (new Set(sourceKeys).size !== sourceKeys.length)
      throw new Error("SHUFFLE_SET_CARD source slot is duplicated");
    const destinationKeys = entries.map(({ toAddress }) =>
      publicRevealKey(toAddress),
    );
    if (new Set(destinationKeys).size !== destinationKeys.length)
      throw new Error("SHUFFLE_SET_CARD destination slot is duplicated");
    const sourceKeySet = new Set(sourceKeys);
    for (const { toAddress } of entries) {
      const occupant = findPublicCard(
        this.#players[toAddress.controller],
        toAddress.location,
        toAddress.sequence,
      );
      if (
        occupant !== undefined &&
        !sourceKeySet.has(publicRevealKey(toAddress))
      )
        throw new Error("SHUFFLE_SET_CARD destination slot is occupied");
    }

    for (const { fromAddress } of entries) {
      removePublicCard(
        this.#players[fromAddress.controller],
        fromAddress.location,
        fromAddress.sequence,
      );
    }
    for (const { to, fromAddress, toAddress, card } of entries) {
      this.#pendingPublicReveals.delete(publicRevealKey(fromAddress));
      this.#pendingPublicReveals.delete(publicRevealKey(toAddress));
      if (toAddress.controller !== this.#viewer) {
        this.#rotatePublicIdentity(card);
        delete card.code;
      }
      card.controller = toAddress.controller;
      card.location = toAddress.location;
      card.sequence = toAddress.sequence;
      card.position = enginePosition(to.position);
      card.faceUp = isFaceUp(to.position);
      insertPublicCard(
        this.#players[toAddress.controller],
        toAddress.location,
        toAddress.sequence,
        card,
      );
    }
  }

  #move(
    rawCode: number,
    from: {
      controller: 0 | 1;
      location: number;
      sequence: number;
      position: number;
    },
    to: {
      controller: 0 | 1;
      location: number;
      sequence: number;
      position: number;
    },
  ): MovedCard {
    const fromPlayer = this.#players[from.controller];
    const fromLocation = engineLocation(from.location);
    const fromVisible = isPublicCard(
      from.controller,
      fromLocation,
      from.position,
      this.#viewer,
    );
    const toPlayer = this.#players[to.controller];
    const toLocation = engineLocation(to.location);
    const toVisible = isPublicCard(
      to.controller,
      toLocation,
      to.position,
      this.#viewer,
    );
    assertFixedDestinationAvailable(
      toPlayer,
      to.controller,
      toLocation,
      to.sequence,
      {
        controller: from.controller,
        location: fromLocation,
        sequence: from.sequence,
      },
    );

    let card = removePublicCard(fromPlayer, fromLocation, from.sequence);
    if (card === undefined) {
      if (isFixedLocation(fromLocation))
        throw new Error(
          `Fixed slot ${fromLocation} ${from.sequence} for player ${from.controller} is empty`,
        );
      card = this.#createCard(
        from.controller,
        fromLocation,
        from.sequence,
        from.position,
        fromVisible ? rawCode : undefined,
      );
      if (fromLocation === "deck")
        fromPlayer.deckCount = Math.max(0, fromPlayer.deckCount - 1);
    }
    if (fromLocation === "extra")
      fromPlayer.extraDeckCount = Math.max(0, fromPlayer.extraDeckCount - 1);
    const confirmedCode = this.#consumePendingPublicReveal(from, rawCode);
    const confirmedForMove = confirmedCode !== undefined;
    if (confirmedCode !== undefined) card.code = confirmedCode;
    this.#clearPendingPublicRevealsForMove(from, to);

    const priorInstanceId = card.instanceId;
    const priorCode = card.code;
    const sourceWasKnown = card.code !== undefined;
    const preservesKnownIdentity =
      (fromVisible || confirmedForMove) &&
      !toVisible &&
      sourceWasKnown &&
      isFixedLocation(toLocation) &&
      isFaceDown(to.position);
    const staleHiddenCorrelation =
      !fromVisible && sourceWasKnown && !confirmedForMove;

    if (
      staleHiddenCorrelation ||
      ((fromVisible || confirmedForMove) &&
        !toVisible &&
        !preservesKnownIdentity)
    ) {
      this.#rotatePublicIdentity(card);
      delete card.code;
    }
    if (countersResetOnMove(fromLocation, toLocation)) card.counters = [];
    card.controller = to.controller;
    card.location = toLocation;
    card.sequence = to.sequence;
    card.position = enginePosition(to.position);
    card.faceUp = isFaceUp(to.position);
    if (toVisible && rawCode > 0) card.code = cardCode(rawCode);
    else if (!preservesKnownIdentity) delete card.code;

    const stored = insertPublicCard(toPlayer, toLocation, to.sequence, card);
    if (!stored && toLocation === "deck") toPlayer.deckCount += 1;
    if (toLocation === "extra") toPlayer.extraDeckCount += 1;
    fromPlayer.handCount = fromPlayer.hand.length;
    toPlayer.handCount = toPlayer.hand.length;
    if (
      fromLocation === "deck" ||
      fromLocation === "extra" ||
      fromLocation === "hand"
    )
      fromPlayer.dirtyFlags |= DIRTY_SCALAR;
    if (
      toLocation === "deck" ||
      toLocation === "extra" ||
      toLocation === "hand"
    )
      toPlayer.dirtyFlags |= DIRTY_SCALAR;
    return {
      ...(toVisible
        ? card.code === undefined
          ? {}
          : { card: card.code }
        : (fromVisible || confirmedForMove) && priorCode !== undefined
          ? { card: priorCode }
          : {}),
      ...(fromVisible || confirmedForMove
        ? { instanceId: priorInstanceId }
        : toVisible
          ? { instanceId: card.instanceId }
          : {}),
    };
  }

  #moveOverlay(
    rawCode: number,
    from: {
      controller: 0 | 1;
      location: number;
      sequence: number;
      position: number;
      overlay_sequence?: number;
    },
    to: {
      controller: 0 | 1;
      location: number;
      sequence: number;
      position: number;
      overlay_sequence?: number;
    },
  ): OverlayMoveUpdate {
    const fromOverlay = isOverlayAddress(from);
    const toOverlay = isOverlayAddress(to);
    if (toOverlay && (!Number.isSafeInteger(rawCode) || rawCode <= 0))
      throw new Error("Overlay MOVE omitted material card code");
    const fromLocation = engineLocation(from.location);
    const toLocation = engineLocation(to.location);
    const endpointFromVisible = isPublicOverlayMoveEndpoint(
      from,
      fromLocation,
      this.#viewer,
    );
    const toVisible = isPublicOverlayMoveEndpoint(to, toLocation, this.#viewer);
    /* Only a monster-zone card carries an overlay list here, but the core
       addresses overlay units on hosts elsewhere too: an Xyz Summon attaches
       its materials while the Xyz monster is still in the Extra Deck, and an
       Xyz that has left the field keeps addressing its units against the
       Graveyard or the banished pile. An overlay endpoint away from the
       monster zone therefore names a pile this projection never models, and
       the material only enters or leaves view at its other endpoint. */
    const fromHostModelled = fromOverlay && fromLocation === "monster";
    const toHostModelled = toOverlay && toLocation === "monster";
    const sourceHost = fromHostModelled
      ? findPublicCard(
          this.#players[from.controller],
          fromLocation,
          from.sequence,
        )
      : undefined;
    const sourceOrdinal = from.overlay_sequence ?? 0;
    const sourceMaterial = sourceHost?.overlayMaterials[sourceOrdinal];
    const fromVisible = fromHostModelled
      ? sourceMaterial?.identityVisible === true
      : endpointFromVisible;
    const fallbackMoved: MovedCard =
      rawCode > 0 && (fromVisible || toVisible)
        ? { card: cardCode(rawCode) }
        : {};
    if (fromHostModelled && sourceMaterial === undefined)
      return { moved: fallbackMoved, failure: "source_unavailable" };
    const sourceCard = fromOverlay
      ? undefined
      : findPublicCard(
          this.#players[from.controller],
          fromLocation,
          from.sequence,
        );
    const destinationHost = toHostModelled
      ? findPublicCard(this.#players[to.controller], toLocation, to.sequence)
      : undefined;
    if (toHostModelled && destinationHost === undefined)
      return { moved: fallbackMoved, failure: "destination_unavailable" };
    if (toHostModelled && sourceCard !== undefined) {
      if (sourceCard.overlayMaterials.length > 0)
        return { moved: fallbackMoved, failure: "nested_materials" };
    } else if (!toOverlay) {
      assertFixedDestinationAvailable(
        this.#players[to.controller],
        to.controller,
        toLocation,
        to.sequence,
        fromOverlay
          ? { controller: from.controller, location: "deck", sequence: 0 }
          : {
              controller: from.controller,
              location: fromLocation,
              sequence: from.sequence,
            },
      );
    }

    let card: MutableCard | undefined;
    let detachedMaterial: MutableOverlayMaterial | undefined;
    if (fromHostModelled) {
      detachedMaterial = sourceHost!.overlayMaterials.splice(
        sourceOrdinal,
        1,
      )[0];
      sourceHost!.overlayMaterials.forEach((entry, sequence) => {
        entry.sequence = sequence;
      });
      this.#players[from.controller].dirtyFlags |= DIRTY_MONSTERS;
    } else if (fromOverlay && !toOverlay) {
      /* Nothing to take out of an unmodelled pile: the unit becomes visible
         for the first time at its destination. */
      card = this.#createCard(
        to.controller,
        toLocation,
        to.sequence,
        to.position,
        toVisible && rawCode > 0 ? rawCode : undefined,
      );
    } else {
      const fromPlayer = this.#players[from.controller];
      card = removePublicCard(fromPlayer, fromLocation, from.sequence);
      if (card === undefined) {
        if (isFixedLocation(fromLocation))
          throw new Error(
            `Fixed slot ${fromLocation} ${from.sequence} for player ${from.controller} is empty`,
          );
        card = this.#createCard(
          from.controller,
          fromLocation,
          from.sequence,
          from.position,
          fromVisible && rawCode > 0 ? rawCode : undefined,
        );
      }
      if (fromLocation === "deck")
        fromPlayer.deckCount = Math.max(0, fromPlayer.deckCount - 1);
      if (fromLocation === "extra")
        fromPlayer.extraDeckCount = Math.max(0, fromPlayer.extraDeckCount - 1);
    }

    const priorInstanceId = card?.instanceId ?? detachedMaterial?.instanceId;
    const priorCode = card?.code ?? detachedMaterial?.code;
    if (fromVisible && !toVisible && card !== undefined)
      this.#rotatePublicIdentity(card);
    const currentInstanceId = card?.instanceId ?? detachedMaterial?.instanceId;
    if (toHostModelled) {
      const host = destinationHost!;
      const material: MutableOverlayMaterial = detachedMaterial ?? {
        instanceId: card!.instanceId,
        code: cardCode(rawCode),
        identityVisible: toVisible,
        sequence: to.overlay_sequence ?? host.overlayMaterials.length,
        owner: card!.owner,
      };
      material.code = cardCode(rawCode);
      material.identityVisible = toVisible;
      const ordinal = Math.min(
        to.overlay_sequence ?? host.overlayMaterials.length,
        host.overlayMaterials.length,
      );
      host.overlayMaterials.splice(ordinal, 0, material);
      host.overlayMaterials.forEach((entry, sequence) => {
        entry.sequence = sequence;
      });
      this.#players[to.controller].dirtyFlags |= DIRTY_MONSTERS;
    } else if (toOverlay) {
      /* The unit is now inside an unmodelled pile. It has already left every
         public zone above, and it comes back into view through the host's own
         reconciliation once that host reaches a monster zone. */
    } else {
      const toPlayer = this.#players[to.controller];
      const moved =
        card ??
        ({
          instanceId: detachedMaterial!.instanceId,
          /* A material read back from the core carries no recorded owner. A
             card only ever leaves play into its own owner's pile, so the
             destination's controller is that owner. */
          owner: detachedMaterial!.owner ?? asPlayer(to.controller),
          controller: to.controller,
          location: toLocation,
          sequence: to.sequence,
          position: enginePosition(to.position),
          faceUp: isFaceUp(to.position),
          counters: [],
          overlayMaterials: [],
        } satisfies MutableCard);
      moved.controller = to.controller;
      moved.location = toLocation;
      moved.sequence = to.sequence;
      moved.position = enginePosition(to.position);
      moved.faceUp = isFaceUp(to.position);
      if (toVisible && rawCode > 0) moved.code = cardCode(rawCode);
      else if (!toVisible) delete moved.code;
      const stored = insertPublicCard(toPlayer, toLocation, to.sequence, moved);
      if (!stored && toLocation === "deck") toPlayer.deckCount += 1;
      if (toLocation === "extra") toPlayer.extraDeckCount += 1;
    }

    this.#players[from.controller].handCount =
      this.#players[from.controller].hand.length;
    this.#players[to.controller].handCount =
      this.#players[to.controller].hand.length;
    if (
      fromLocation === "deck" ||
      fromLocation === "extra" ||
      fromLocation === "hand"
    )
      this.#players[from.controller].dirtyFlags |= DIRTY_SCALAR;
    if (
      toLocation === "deck" ||
      toLocation === "extra" ||
      toLocation === "hand"
    )
      this.#players[to.controller].dirtyFlags |= DIRTY_SCALAR;
    const eventCode =
      toVisible && rawCode > 0
        ? cardCode(rawCode)
        : fromVisible
          ? priorCode
          : undefined;
    const eventInstanceId = fromVisible
      ? priorInstanceId
      : toVisible
        ? currentInstanceId
        : undefined;
    return {
      moved: {
        ...(eventCode === undefined ? {} : { card: eventCode }),
        ...(eventInstanceId === undefined
          ? {}
          : { instanceId: eventInstanceId }),
      },
    };
  }

  #changePosition(
    rawCode: number,
    controller: number,
    location: number,
    sequence: number,
    position: number,
  ): void {
    const playerIndex = asPlayer(controller);
    const publicLocation = engineLocation(location);
    const player = this.#players[playerIndex];
    const card = findPublicCard(player, publicLocation, sequence);
    if (card === undefined) {
      if (isFixedLocation(publicLocation))
        throw new Error(
          `Fixed slot ${publicLocation} ${sequence} for player ${playerIndex} is empty`,
        );
      return;
    }
    const nextPosition = enginePosition(position);
    const visible = isCardIdentityVisible(
      this.#viewer,
      playerIndex,
      publicLocation,
      nextPosition,
    );
    card.position = nextPosition;
    card.faceUp = isFaceUp(position);
    if (visible && rawCode > 0) card.code = cardCode(rawCode);
    else if (
      playerIndex !== this.#viewer &&
      !isFixedLocation(publicLocation) &&
      card.code !== undefined
    ) {
      this.#rotatePublicIdentity(card);
      delete card.code;
    }
    player.dirtyFlags |= zoneDirtyBit(publicLocation);
  }

  #updateCounter(
    operation: "add" | "remove",
    type: number,
    controller: number,
    rawLocation: number,
    sequence: number,
    count: number,
  ):
    | Extract<ProjectionReconciliationRequest, { readonly type: "counters" }>
    | undefined {
    const player = asPlayer(controller);
    const location = engineLocation(rawLocation);
    validateCounterType(type);
    if (!Number.isSafeInteger(count) || count < 0 || count > 0xffff)
      throw new Error("Counter delta is outside uint16 bounds");
    if (!Number.isSafeInteger(sequence) || sequence < 0 || sequence > 255)
      throw new Error("Counter address sequence is invalid");
    if (count === 0) return undefined;
    const request = {
      type: "counters" as const,
      controller: player,
      location: rawLocation,
      sequence,
    };
    const host = findPublicCard(this.#players[player], location, sequence);
    if (host === undefined) return request;
    const index = host.counters.findIndex((counter) => counter.type === type);
    const current = index < 0 ? undefined : host.counters[index];
    if (operation === "remove") {
      if (current === undefined || current.count < count) return request;
      const next = current.count - count;
      if (next === 0) host.counters.splice(index, 1);
      else current.count = next;
      this.#players[player].dirtyFlags |= zoneDirtyBit(location);
      return undefined;
    }
    const next = (current?.count ?? 0) + count;
    if (next > 0xffff) return request;
    if (current === undefined) {
      const name = this.#counterName(type);
      if (
        host.counters.length >= 256 ||
        this.#counterEntryCount() >= 1_024 ||
        this.#stateTextUnits() + name.length > 262_144
      )
        return request;
      host.counters.push({ type, name, count: next });
      host.counters.sort((left, right) => left.type - right.type);
    } else current.count = next;
    this.#players[player].dirtyFlags |= zoneDirtyBit(location);
    return undefined;
  }

  #counterEntryCount(): number {
    return this.#players.reduce(
      (stateTotal, player) =>
        stateTotal +
        [
          ...player.hand,
          ...player.extraDeck,
          ...player.monsters,
          ...player.spellsAndTraps,
          ...player.graveyard,
          ...player.banished,
        ].reduce((total, card) => total + card.counters.length, 0),
      0,
    );
  }

  #stateTextUnits(): number {
    const counterText = this.#players.reduce(
      (stateTotal, player) =>
        stateTotal +
        [
          ...player.hand,
          ...player.extraDeck,
          ...player.monsters,
          ...player.spellsAndTraps,
          ...player.graveyard,
          ...player.banished,
        ].reduce(
          (total, card) =>
            total +
            card.counters.reduce(
              (cardTotal, counter) => cardTotal + counter.name.length,
              0,
            ),
          0,
        ),
      0,
    );
    return (
      counterText +
      this.#chain.reduce(
        (total, link) =>
          total + link.label.length + (link.description?.length ?? 0),
        0,
      )
    );
  }

  #appendChainLink(message: {
    readonly code: number;
    readonly controller: number;
    readonly location: number;
    readonly sequence: number;
    readonly position: number;
    readonly overlay_sequence?: number;
    readonly triggering_controller: number;
    readonly description: bigint;
    readonly chain_size: number;
  }): void {
    if (
      !Number.isSafeInteger(message.chain_size) ||
      message.chain_size !== this.#chain.length + 1 ||
      message.chain_size > 255
    )
      throw new Error("CHAINING link index is invalid");
    const controller = asPlayer(message.triggering_controller);
    const source = this.#chainSource(message);
    const visible = source !== undefined;
    const description = visible
      ? cleanProjectionText(
          this.#textDependencies === undefined
            ? undefined
            : resolveEffectDescription(
                message.description,
                this.#textDependencies,
              ),
        )
      : undefined;
    const label = visible
      ? (cleanProjectionText(
          this.#textDependencies?.texts.get(source.card)?.name,
        ) ?? "Card effect")
      : "Card effect";
    if (
      this.#stateTextUnits() + label.length + (description?.length ?? 0) >
      262_144
    )
      throw new Error("Chain text exceeds public state limit");
    this.#chain.push({
      index: message.chain_size,
      controller,
      sourceIdentityVisible: visible,
      ...(source === undefined
        ? {}
        : {
            sourceInstanceId: source.instanceId,
            sourceCard: source.card,
          }),
      label,
      ...(description === undefined ? {} : { description }),
      phase: "pending",
      outcome: "normal",
    });
    this.#chainProjection = undefined;
  }

  #chainSource(message: {
    readonly code: number;
    readonly controller: number;
    readonly location: number;
    readonly sequence: number;
    readonly position: number;
    readonly overlay_sequence?: number;
  }):
    | { readonly instanceId: CardInstanceId; readonly card: CardCode }
    | undefined {
    const controller = asPlayer(message.controller);
    const location = engineLocation(message.location);
    if (isOverlayAddress(message)) {
      const host = findPublicCard(
        this.#players[controller],
        location,
        message.sequence,
      );
      const material = host?.overlayMaterials[message.overlay_sequence ?? 0];
      return material?.identityVisible === true &&
        material.code === message.code
        ? { instanceId: material.instanceId, card: material.code }
        : undefined;
    }
    const card = findPublicCard(
      this.#players[controller],
      location,
      message.sequence,
    );
    if (
      card?.code === undefined ||
      card.code !== message.code ||
      !isPublicCard(controller, location, message.position, this.#viewer)
    )
      return undefined;
    return { instanceId: card.instanceId, card: card.code };
  }

  /* The core announces targets after the activation that named them, so they
     belong to the link the chain is currently building. Nothing is invented
     when no link is open — a target with no activation to attach to is dropped
     rather than guessed onto the previous one. */
  #appendChainTargets(
    cards: readonly {
      readonly controller: 0 | 1;
      readonly location: number;
      readonly sequence: number;
      readonly position: number;
      readonly overlay_sequence?: number;
    }[],
  ): void {
    const link = this.#chain.at(-1);
    if (link === undefined) return;
    const targets = link.targets ?? [];
    for (const address of cards) {
      if (targets.length >= MAXIMUM_CHAIN_TARGETS) break;
      if (isOverlayAddress(address)) continue;
      const controller = asPlayer(address.controller);
      const location = publicLocationOrUndefined(address.location);
      if (location === undefined) continue;
      const card = findPublicCard(
        this.#players[controller],
        location,
        address.sequence,
      );
      const identityVisible =
        card?.code !== undefined &&
        isPublicCard(controller, location, address.position, this.#viewer);
      targets.push(
        Object.freeze({
          identityVisible,
          controller,
          location,
          ...(identityVisible && card !== undefined
            ? { instanceId: card.instanceId, card: card.code }
            : {}),
        }),
      );
    }
    link.targets = targets;
    this.#chainProjection = undefined;
  }

  #requireChainLink(index: number): MutableChainLink {
    if (!Number.isSafeInteger(index) || index < 1 || index > 255)
      throw new Error("Chain link index is invalid");
    const link = this.#chain[index - 1];
    if (link === undefined || link.index !== index)
      throw new Error("Chain status references an unknown link");
    return link;
  }

  #setChainPhase(index: number, phase: PublicChainPhase): void {
    this.#requireChainLink(index).phase = phase;
    this.#chainProjection = undefined;
  }

  #setChainOutcome(
    index: number,
    outcome: Exclude<PublicChainOutcome, "normal">,
  ): void {
    const link = this.#requireChainLink(index);
    if (link.outcome !== "negated" || outcome === "negated") {
      link.outcome = outcome;
      this.#chainProjection = undefined;
    }
  }

  #counterName(type: number): string {
    const value = cleanProjectionText(
      this.#textDependencies?.strings.counter[`0x${type.toString(16)}`],
      1_024,
    );
    return value ?? `Counter 0x${type.toString(16).toUpperCase()}`;
  }

  #seedOwnExtraDeck(codes: readonly CardCode[]): void {
    const state = this.#players[this.#viewer];
    state.extraDeck = codes.map((code, sequence) => ({
      instanceId: this.#nextInstanceId(),
      code,
      owner: this.#viewer,
      controller: this.#viewer,
      location: "extra",
      sequence,
      position: "faceDownDefense",
      faceUp: false,
      counters: [],
      overlayMaterials: [],
    }));
  }

  #nextInstanceId(): CardInstanceId {
    this.#cardSequence += 1;
    return cardInstanceId(`card-${this.#cardSequence}`);
  }

  #rotatePublicIdentity(card: MutableCard): void {
    card.instanceId = this.#nextInstanceId();
  }

  #createCard(
    owner: PlayerIndex,
    location: PublicLocation,
    sequence: number,
    position: number,
    code?: number,
  ): MutableCard {
    return {
      instanceId: this.#nextInstanceId(),
      ...(code === undefined || code <= 0 ? {} : { code: cardCode(code) }),
      owner,
      controller: owner,
      location,
      sequence,
      position: enginePosition(position),
      faceUp: isFaceUp(position),
      counters: [],
      overlayMaterials: [],
    };
  }
}

function mutablePlayer(
  deckCount: number,
  extraDeckCount: number,
): MutablePlayer {
  return {
    lifePoints: 8000,
    deckCount,
    deckReveals: new Map(),
    extraDeckCount,
    handCount: 0,
    handArrivals: 0,
    hand: [],
    extraDeck: [],
    monsters: [],
    spellsAndTraps: [],
    graveyard: [],
    banished: [],
    dirtyFlags: DIRTY_ALL,
  };
}

// Static frozen templates for unrevealed deck slots avoid allocating 40+ frozen
// objects on every draw when deckReveals is empty.
const UNREVEALED_DECK_SLOTS: [PublicCard[], PublicCard[]] = [[], []];
const UNREVEALED_DECK_ARRAYS: [
  (readonly PublicCard[])[],
  (readonly PublicCard[])[],
] = [[EMPTY_FROZEN_ARRAY], [EMPTY_FROZEN_ARRAY]];

function unrevealedDeckSlot(player: PlayerIndex, offset: number): PublicCard {
  const cache = UNREVEALED_DECK_SLOTS[player];
  let slot = cache[offset];
  if (slot === undefined) {
    slot = Object.freeze({
      instanceId: cardInstanceId(`deck-p${player}-${offset}`),
      owner: player,
      controller: player,
      location: "deck" as const,
      sequence: offset,
      position: "faceDownAttack" as const,
      faceUp: false,
      counters: EMPTY_FROZEN_ARRAY,
      overlayMaterials: EMPTY_FROZEN_ARRAY,
    });
    cache[offset] = slot;
  }
  return slot;
}

function unrevealedDeckArray(
  player: PlayerIndex,
  count: number,
): readonly PublicCard[] {
  if (count <= 0) return EMPTY_FROZEN_ARRAY;
  const arrays = UNREVEALED_DECK_ARRAYS[player];
  let arr = arrays[count];
  if (arr === undefined) {
    const slots = new Array<PublicCard>(count);
    for (let offset = 0; offset < count; offset += 1) {
      slots[offset] = unrevealedDeckSlot(player, offset);
    }
    arr = Object.freeze(slots);
    arrays[count] = arr;
  }
  return arr;
}

// Weak caches retain immutable projections only while their game-local source
// objects live. Every observable field is checked before reusing a projection.
const deckProjectionCache = new WeakMap<
  MutablePlayer,
  {
    count: number;
    reveals: Map<number, CardCode>;
    cards: readonly PublicCard[];
  }
>();
const cardProjectionCache = new WeakMap<MutableCard, PublicCard>();
const playerProjectionCache = new WeakMap<MutablePlayer, PublicPlayerState>();
function projectDeck(
  player: MutablePlayer,
  index: PlayerIndex,
): readonly PublicCard[] {
  if (player.deckReveals.size === 0)
    return unrevealedDeckArray(index, player.deckCount);
  const cached = deckProjectionCache.get(player);
  if (
    cached &&
    cached.count === player.deckCount &&
    cached.reveals.size === player.deckReveals.size &&
    [...player.deckReveals].every(
      ([slot, code]) => cached.reveals.get(slot) === code,
    )
  )
    return cached.cards;
  const slots = new Array<PublicCard>(player.deckCount);
  for (let offset = 0; offset < player.deckCount; offset += 1) {
    const code = player.deckReveals.get(offset);
    slots[offset] =
      code === undefined
        ? unrevealedDeckSlot(index, offset)
        : Object.freeze({
            instanceId: cardInstanceId(`deck-p${index}-${offset}`),
            code,
            owner: index,
            controller: index,
            location: "deck" as const,
            sequence: offset,
            position: "faceUpAttack" as const,
            faceUp: true,
            counters: EMPTY_FROZEN_ARRAY,
            overlayMaterials: EMPTY_FROZEN_ARRAY,
          });
  }
  const cards = Object.freeze(slots);
  deckProjectionCache.set(player, {
    count: player.deckCount,
    reveals: new Map(player.deckReveals),
    cards,
  });
  return cards;
}

function projectZone(
  source: readonly MutableCard[],
  previous: readonly PublicCard[] | undefined,
): readonly PublicCard[] {
  if (source.length === 0) return EMPTY_FROZEN_ARRAY;
  if (previous !== undefined && previous.length === source.length) {
    let same = true;
    let projected: PublicCard[] | undefined;
    for (let i = 0; i < source.length; i += 1) {
      const card = immutableCard(source[i]!);
      if (card !== previous[i]) {
        if (same) {
          same = false;
          projected = previous.slice(0, i);
        }
        projected!.push(card);
      } else if (projected !== undefined) {
        projected.push(card);
      }
    }
    if (same) return previous;
    return Object.freeze(projected!);
  }
  const projected = new Array<PublicCard>(source.length);
  for (let i = 0; i < source.length; i += 1) {
    projected[i] = immutableCard(source[i]!);
  }
  return Object.freeze(projected);
}

function immutablePlayer(
  player: PlayerIndex,
  value: MutablePlayer,
  includeHandIdentities: boolean,
): PublicPlayerState {
  const old = playerProjectionCache.get(value);
  const dirty = value.dirtyFlags;
  if (old !== undefined && dirty === 0) return old;
  const deck =
    old !== undefined && (dirty & DIRTY_SCALAR) === 0
      ? old.deck
      : projectDeck(value, player);
  const hand = !includeHandIdentities
    ? EMPTY_FROZEN_ARRAY
    : old !== undefined && (dirty & DIRTY_HAND) === 0
      ? old.hand
      : projectZone(value.hand, old?.hand);
  const extraDeck =
    old !== undefined && (dirty & DIRTY_EXTRA) === 0
      ? old.extraDeck
      : projectZone(value.extraDeck, old?.extraDeck);
  const monsters =
    old !== undefined && (dirty & DIRTY_MONSTERS) === 0
      ? old.monsters
      : projectZone(value.monsters, old?.monsters);
  const spellsAndTraps =
    old !== undefined && (dirty & DIRTY_SPELL_TRAP) === 0
      ? old.spellsAndTraps
      : projectZone(value.spellsAndTraps, old?.spellsAndTraps);
  const graveyard =
    old !== undefined && (dirty & DIRTY_GRAVEYARD) === 0
      ? old.graveyard
      : projectZone(value.graveyard, old?.graveyard);
  const banished =
    old !== undefined && (dirty & DIRTY_BANISHED) === 0
      ? old.banished
      : projectZone(value.banished, old?.banished);
  value.dirtyFlags = 0;
  if (
    old !== undefined &&
    old.deck === deck &&
    old.lifePoints === value.lifePoints &&
    old.deckCount === value.deckCount &&
    old.extraDeckCount === value.extraDeckCount &&
    old.handCount === value.handCount &&
    old.hand === hand &&
    old.extraDeck === extraDeck &&
    old.monsters === monsters &&
    old.spellsAndTraps === spellsAndTraps &&
    old.graveyard === graveyard &&
    old.banished === banished
  )
    return old;
  const result = Object.freeze({
    player,
    lifePoints: value.lifePoints,
    deckCount: value.deckCount,
    deck,
    extraDeckCount: value.extraDeckCount,
    handCount: value.handCount,
    hand,
    extraDeck,
    monsters,
    spellsAndTraps,
    graveyard,
    banished,
  });
  playerProjectionCache.set(value, result);
  return result;
}

function immutableCard(value: MutableCard): PublicCard {
  const old = cardProjectionCache.get(value);
  if (
    old &&
    old.instanceId === value.instanceId &&
    old.code === value.code &&
    old.owner === value.owner &&
    old.controller === value.controller &&
    old.location === value.location &&
    old.sequence === value.sequence &&
    old.displayOrder === value.displayOrder &&
    old.position === value.position &&
    old.faceUp === value.faceUp &&
    old.counters.length === value.counters.length &&
    old.overlayMaterials.length === value.overlayMaterials.length &&
    (value.counters.length === 0 ||
      value.counters.every((v, i) => {
        const c = old.counters[i]!;
        return c.type === v.type && c.name === v.name && c.count === v.count;
      })) &&
    (value.overlayMaterials.length === 0 ||
      value.overlayMaterials.every((v, i) => {
        const c = old.overlayMaterials[i]!;
        return (
          c.instanceId === v.instanceId &&
          c.code === v.code &&
          c.identityVisible === v.identityVisible &&
          c.sequence === v.sequence
        );
      }))
  )
    return old;
  const result = Object.freeze({
    ...value,
    counters:
      value.counters.length === 0
        ? EMPTY_FROZEN_ARRAY
        : Object.freeze(
            value.counters.map((counter): PublicCounter =>
              Object.freeze({ ...counter }),
            ),
          ),
    overlayMaterials:
      value.overlayMaterials.length === 0
        ? EMPTY_FROZEN_ARRAY
        : Object.freeze(
            value.overlayMaterials.map((material): PublicOverlayMaterial =>
              Object.freeze({
                instanceId: material.instanceId,
                code: material.code,
                identityVisible: material.identityVisible,
                sequence: material.sequence,
              }),
            ),
          ),
  });
  cardProjectionCache.set(value, result);
  return result;
}

function publicZone(
  player: MutablePlayer,
  location: PublicLocation,
): MutableCard[] | null {
  switch (location) {
    case "hand":
      return player.hand;
    case "monster":
      return player.monsters;
    case "spellTrap":
    case "field":
      return player.spellsAndTraps;
    case "graveyard":
      return player.graveyard;
    case "banished":
      return player.banished;
    case "extra":
      return player.extraDeck;
    case "deck":
      return null;
  }
}

interface FixedAddress {
  readonly controller: PlayerIndex;
  readonly location: PublicLocation;
  readonly sequence: number;
}

function findPublicCard(
  player: MutablePlayer,
  location: PublicLocation,
  sequence: number,
): MutableCard | undefined {
  const zone = publicZone(player, location);
  if (zone === null) return undefined;
  if (isFixedLocation(location) || location === "extra")
    return zone.find(
      (card) => card.location === location && card.sequence === sequence,
    );
  return zone[sequence];
}

function removePublicCard(
  player: MutablePlayer,
  location: PublicLocation,
  sequence: number,
): MutableCard | undefined {
  const zone = publicZone(player, location);
  if (zone === null) return undefined;
  if (isFixedLocation(location) || location === "extra") {
    const index = zone.findIndex(
      (card) => card.location === location && card.sequence === sequence,
    );
    if (index < 0) return undefined;
    player.dirtyFlags |= zoneDirtyBit(location);
    return zone.splice(index, 1)[0];
  }
  const [card] = zone.splice(sequence, 1);
  if (card !== undefined) {
    resequence(zone);
    player.dirtyFlags |= zoneDirtyBit(location);
  }
  return card;
}

/**
 * A card entering a hand takes the next arrival rank, so a searched card lands
 * at the right end; a card leaving one drops the rank it no longer needs.
 */
function takeHandArrival(player: MutablePlayer, card: MutableCard): void {
  card.displayOrder = player.handArrivals;
  player.handArrivals += 1;
}

function insertPublicCard(
  player: MutablePlayer,
  location: PublicLocation,
  sequence: number,
  card: MutableCard,
): boolean {
  if (location === "hand") takeHandArrival(player, card);
  else delete card.displayOrder;
  const zone = publicZone(player, location);
  if (zone === null) return false;
  player.dirtyFlags |= zoneDirtyBit(location);
  if (isFixedLocation(location)) {
    zone.push(card);
    return true;
  }
  if (location === "extra") {
    const index = zone.findIndex((entry) => entry.sequence >= sequence);
    zone.splice(index < 0 ? zone.length : index, 0, card);
    return true;
  }
  zone.splice(Math.min(sequence, zone.length), 0, card);
  resequence(zone);
  return true;
}

function assertFixedDestinationAvailable(
  player: MutablePlayer,
  controller: PlayerIndex,
  location: PublicLocation,
  sequence: number,
  from: FixedAddress,
): void {
  if (!isFixedLocation(location)) return;
  const occupant = findPublicCard(player, location, sequence);
  if (occupant === undefined) return;
  if (
    from.controller === controller &&
    from.location === location &&
    from.sequence === sequence
  )
    return;
  throw new Error(
    `Fixed slot ${location} ${sequence} for player ${controller} is already occupied`,
  );
}

/**
 * ADR-014: the human may only learn a concealed opponent identity for a card
 * in a fixed field slot, where the projector attested it itself. The client
 * validator rejects anything else, and that rejection terminates the Worker
 * mid-duel — so the producer asserts its own output first and fails closed.
 */
function assertConcealedOpponentIdentities(player: PublicPlayerState): void {
  const zones = [
    player.hand,
    player.deck,
    player.extraDeck,
    player.monsters,
    player.spellsAndTraps,
    player.graveyard,
    player.banished,
  ];
  for (const cards of zones) {
    for (const card of cards) {
      if (card.faceUp || card.code === undefined) continue;
      if (!isFixedLocation(card.location))
        throw new Error(
          "Concealed opponent card outside a fixed field slot carries a code",
        );
    }
  }
}

function isFixedLocation(location: PublicLocation): boolean {
  return (
    location === "monster" || location === "spellTrap" || location === "field"
  );
}

function publicRevealKey(address: {
  readonly controller: PlayerIndex;
  readonly location: PublicLocation;
  readonly sequence: number;
}): string {
  return `${address.controller}:${address.location}:${address.sequence}`;
}

function countersResetOnMove(
  from: PublicLocation,
  to: PublicLocation,
): boolean {
  return isFixedLocation(from) && from !== to;
}

function reconciliationRequestsForMove(
  from: {
    readonly controller: 0 | 1;
    readonly location: number;
    readonly sequence: number;
    readonly overlay_sequence?: number;
  },
  to: {
    readonly controller: 0 | 1;
    readonly location: number;
    readonly sequence: number;
    readonly overlay_sequence?: number;
  },
): readonly ProjectionReconciliationRequest[] {
  const requests: ProjectionReconciliationRequest[] = [];
  for (const endpoint of [from, to]) {
    if (isMonsterOverlayAddress(endpoint)) {
      requests.push({
        type: "overlayMaterials",
        controller: endpoint.controller,
        location: endpoint.location & ~EngineLocation.OVERLAY,
        sequence: endpoint.sequence,
      });
    }
    if (engineLocation(endpoint.location) === "extra")
      requests.push({ type: "extraDeck", player: endpoint.controller });
  }
  /* An Xyz Summon attaches its materials while the Xyz monster is still in
     the Extra Deck, then moves the finished monster to its zone without
     re-announcing the units it carries. The monster-zone host is the first
     address this projection can hold those units against, so the material
     list is read back from the core the moment the host lands. */
  if (
    !isOverlayAddress(from) &&
    !isOverlayAddress(to) &&
    engineLocation(from.location) === "extra" &&
    engineLocation(to.location) === "monster"
  ) {
    requests.push({
      type: "overlayMaterials",
      controller: to.controller,
      location: EngineLocation.MONSTER,
      sequence: to.sequence,
    });
  }
  const seen = new Set<string>();
  return requests.filter((request) => {
    const key =
      request.type === "extraDeck"
        ? `extra:${request.player}`
        : request.type === "overlayMaterials"
          ? `overlay:${request.controller}:${request.location}:${request.sequence}`
          : `counter:${request.controller}:${request.location}:${request.sequence}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function engineLocation(value: number): PublicLocation {
  switch (value & ~EngineLocation.OVERLAY) {
    case EngineLocation.DECK:
      return "deck";
    case EngineLocation.HAND:
      return "hand";
    case EngineLocation.MONSTER:
      return "monster";
    case EngineLocation.SPELL_TRAP:
      return "spellTrap";
    case EngineLocation.FIELD:
      return "field";
    case EngineLocation.GRAVEYARD:
      return "graveyard";
    case EngineLocation.BANISHED:
      return "banished";
    case EngineLocation.EXTRA:
      return "extra";
    default:
      throw new Error(`Unsupported card location: ${value}`);
  }
}

/** The projected location for an address the core may have built from a zone
    this projection does not carry. Unlike `engineLocation` this reports the
    gap instead of throwing: a target the duel cannot place is worth skipping,
    not worth ending the duel over. */
function publicLocationOrUndefined(value: number): PublicLocation | undefined {
  try {
    return engineLocation(value);
  } catch {
    return undefined;
  }
}

function enginePosition(value: number): CardPosition {
  if ((value & EnginePosition.FACE_UP_ATTACK) !== 0) return "faceUpAttack";
  if ((value & EnginePosition.FACE_DOWN_ATTACK) !== 0) return "faceDownAttack";
  if ((value & EnginePosition.FACE_UP_DEFENSE) !== 0) return "faceUpDefense";
  return "faceDownDefense";
}

function isFaceUp(value: number): boolean {
  return (
    (value &
      (EnginePosition.FACE_UP_ATTACK | EnginePosition.FACE_UP_DEFENSE)) !==
    0
  );
}

function isFaceDown(value: number): boolean {
  return (
    (value &
      (EnginePosition.FACE_DOWN_ATTACK | EnginePosition.FACE_DOWN_DEFENSE)) !==
    0
  );
}

function isPublicCard(
  controller: number,
  location: PublicLocation,
  position: number,
  viewer: PlayerIndex = 0,
): boolean {
  return isCardIdentityVisible(
    viewer,
    asPlayer(controller),
    location,
    enginePosition(position),
  );
}

function isPublicOverlayMoveEndpoint(
  endpoint: {
    readonly controller: 0 | 1;
    readonly location: number;
    readonly position: number;
    readonly overlay_sequence?: number;
  },
  location: PublicLocation,
  viewer: PlayerIndex = 0,
): boolean {
  if (isOverlayAddress(endpoint)) return endpoint.controller === viewer;
  return isPublicCard(endpoint.controller, location, endpoint.position, viewer);
}

function isOverlayAddress(value: {
  readonly location: number;
  readonly overlay_sequence?: number;
}): boolean {
  return (
    value.overlay_sequence !== undefined ||
    (value.location & EngineLocation.OVERLAY) !== 0
  );
}

/**
 * Whether an overlay endpoint names a host this projection can actually carry
 * materials on. Only a monster-zone card has an overlay list here, and an Xyz
 * Summon overlays its materials onto the Xyz monster while that monster is
 * still in the Extra Deck, so the core addresses overlay units on hosts this
 * projection never models.
 */
function isMonsterOverlayAddress(value: {
  readonly location: number;
  readonly overlay_sequence?: number;
}): boolean {
  return (
    isOverlayAddress(value) &&
    (value.location & ~EngineLocation.OVERLAY) === EngineLocation.MONSTER
  );
}

function phase(value: number): DuelPhase {
  switch (value) {
    case EnginePhase.DRAW:
      return "draw";
    case EnginePhase.STANDBY:
      return "standby";
    case EnginePhase.MAIN_1:
      return "main1";
    case EnginePhase.BATTLE_START:
      return "battleStart";
    case EnginePhase.BATTLE_STEP:
      return "battleStep";
    case EnginePhase.DAMAGE:
      return "damage";
    case EnginePhase.DAMAGE_CALCULATION:
      return "damageCalculation";
    case EnginePhase.BATTLE:
      return "battle";
    case EnginePhase.MAIN_2:
      return "main2";
    case EnginePhase.END:
      return "end";
    default:
      return "unknown";
  }
}

function validateCounterType(value: number): void {
  if (!Number.isSafeInteger(value) || value < 1 || value > 0xffff)
    throw new Error("Counter type is outside uint16 bounds");
}

function validateCounterCount(value: number): void {
  if (!Number.isSafeInteger(value) || value < 1 || value > 0xffff)
    throw new Error("Counter count is outside uint16 bounds");
}

function cleanProjectionText(
  value: string | undefined,
  maximumLength = 32_768,
): string | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 && trimmed.length <= maximumLength
    ? trimmed
    : undefined;
}

function resequence(cards: MutableCard[] | null | undefined): void {
  cards?.forEach((card, index) => {
    card.sequence = index;
  });
}

function asPlayer(value: number): PlayerIndex {
  if (value !== 0 && value !== 1)
    throw new Error(`Unsupported player index: ${value}`);
  return value;
}
