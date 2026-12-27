import type { DuelDiagnosticTrace } from "./duel-diagnostics.ts";
import {
  isDuelErrorCode,
  isRecoverableDuelErrorCode,
  type DuelError,
} from "./duel-error.ts";
import type { DuelPresentationEvent } from "./duel-presentation-event.ts";
import type { DuelResult } from "./duel-result.ts";
import type { PlayerPrompt, PromptKind } from "./player-prompt.ts";
import type { SnapshotId } from "./ids.ts";
import type { PublicDuelState } from "./public-duel-state.ts";

export type DuelWorkerEvent =
  | {
      readonly type: "ready";
      readonly coreVersion: readonly [number, number];
      readonly snapshotId?: SnapshotId;
      readonly activeImageManifestSha256?: string;
    }
  | {
      readonly type: "loading";
      readonly stage: string;
      readonly progress?: number;
    }
  | { readonly type: "state"; readonly state: PublicDuelState }
  | {
      readonly type: "event";
      readonly eventSequence: number;
      readonly event: DuelPresentationEvent;
    }
  | { readonly type: "prompt"; readonly prompt: PlayerPrompt }
  | { readonly type: "result"; readonly result: DuelResult }
  | { readonly type: "diagnostics"; readonly trace: DuelDiagnosticTrace }
  | {
      readonly type: "error";
      readonly error: DuelError;
      /* Whether a `restore` command sent right now would be accepted. It
         rides the error rather than the state because the response that
         killed the duel is recorded during the very command that fails, and
         the last state event predates it. */
      readonly canRestore?: boolean;
    }
  /** The duel was rebuilt; the `state` and `prompt` events that follow are the
      position the player left. */
  | { readonly type: "restored" }
  | {
      readonly type: "restore_failed";
      readonly reason: RestoreFailureReason;
      readonly detail?: string;
    }
  | { readonly type: "disposed"; readonly clean: boolean };

/** Why a duel could not be rebuilt. `no_restore_point` covers both a duel the
    player never answered and a trace too long to still hold its own start;
    `replay_diverged` means the rebuilt duel asked a different question than
    the recorded answer belongs to. */
export type RestoreFailureReason =
  "no_restore_point" | "duel_active" | "replay_diverged" | "replay_failed";

const MAXIMUM_ID_LENGTH = 512;
const MAXIMUM_TEXT_LENGTH = 32_768;
const MAXIMUM_CHOICES = 256;
// Announcements may name any card admitted by parseBattleRuntimeInput.
const MAXIMUM_ANNOUNCEMENT_CHOICES = 50_000;
const MAXIMUM_PUBLIC_CARDS = 256;
const MAXIMUM_COUNTERS_PER_CARD = 256;
const MAXIMUM_STATE_COUNTERS = 1_024;
const MAXIMUM_CHAIN_LINKS = 255;
const MAXIMUM_CHAIN_TARGETS = 64;
const MAXIMUM_COUNTER_NAME_LENGTH = 1_024;
const MAXIMUM_STATE_TEXT_UNITS = 262_144;
const MAXIMUM_DIAGNOSTIC_TEXT_UNITS = 1_000_000;
const CHAIN_PHASES = new Set(["pending", "solving", "solved"]);
const CHAIN_OUTCOMES = new Set(["normal", "negated", "disabled"]);

const RESTORE_FAILURE_REASONS: ReadonlySet<string> = new Set([
  "no_restore_point",
  "duel_active",
  "replay_diverged",
  "replay_failed",
] satisfies readonly RestoreFailureReason[]);

const PROMPT_KINDS: ReadonlySet<PromptKind> = new Set([
  "idleCommand",
  "battleCommand",
  "yesNo",
  "effectYesNo",
  "option",
  "chain",
  "selectCard",
  "selectTribute",
  "selectSum",
  "selectUnselectCard",
  "selectPlace",
  "selectDisabledField",
  "selectPosition",
  "sortCard",
  "sortChain",
  "selectCounter",
  "announceNumber",
  "announceAttribute",
  "announceRace",
  "announceCard",
  "rockPaperScissors",
]);

const CHOICE_ACTIONS = new Set([
  "summon",
  "specialSummon",
  "flipSummon",
  "setMonster",
  "setSpellTrap",
  "activate",
  "changePosition",
  "attack",
  "battlePhase",
  "mainPhase2",
  "endPhase",
  "shuffle",
  "yes",
  "no",
  "pass",
  "cancel",
  "finish",
  "select",
]);
const PHASES = new Set([
  "draw",
  "standby",
  "main1",
  "battleStart",
  "battleStep",
  "damage",
  "damageCalculation",
  "battle",
  "main2",
  "end",
  "unknown",
]);
const POSITIONS = new Set([
  "faceUpAttack",
  "faceDownAttack",
  "faceUpDefense",
  "faceDownDefense",
]);
const LOCATIONS = new Set([
  "deck",
  "hand",
  "monster",
  "spellTrap",
  "field",
  "graveyard",
  "banished",
  "extra",
]);
const PLACE_LOCATIONS = new Set(["monster", "spellTrap", "field", "pendulum"]);

const READY_EVENT_KEYS: ReadonlySet<string> = new Set([
  "type",
  "coreVersion",
  "snapshotId",
  "activeImageManifestSha256",
]);
const LOADING_EVENT_KEYS: ReadonlySet<string> = new Set([
  "type",
  "stage",
  "progress",
]);
const STATE_EVENT_KEYS: ReadonlySet<string> = new Set(["type", "state"]);
const PRESENTATION_WRAPPER_KEYS: ReadonlySet<string> = new Set([
  "type",
  "eventSequence",
  "event",
]);
const PROMPT_EVENT_KEYS: ReadonlySet<string> = new Set(["type", "prompt"]);
const RESULT_EVENT_KEYS: ReadonlySet<string> = new Set(["type", "result"]);
const DIAGNOSTICS_EVENT_KEYS: ReadonlySet<string> = new Set(["type", "trace"]);
const ERROR_EVENT_KEYS: ReadonlySet<string> = new Set([
  "type",
  "error",
  "canRestore",
]);
const TYPE_ONLY_KEYS: ReadonlySet<string> = new Set(["type"]);
const RESTORE_FAILED_EVENT_KEYS: ReadonlySet<string> = new Set([
  "type",
  "reason",
  "detail",
]);
const DISPOSED_EVENT_KEYS: ReadonlySet<string> = new Set(["type", "clean"]);
const PROMPT_KEYS: ReadonlySet<string> = new Set([
  "id",
  "kind",
  "player",
  "title",
  "message",
  "contextCard",
  "choices",
  "minimum",
  "maximum",
  "cancelable",
  "ordered",
  "requiredTotal",
  "sumMode",
  "mandatoryContributions",
]);
const PROMPT_CHOICE_KEYS: ReadonlySet<string> = new Set([
  "id",
  "label",
  "action",
  "card",
  "place",
  "value",
  "selected",
  "allocationMaximum",
]);
const PROMPT_CARD_KEYS: ReadonlySet<string> = new Set([
  "instanceId",
  "code",
  "name",
  "description",
  "controller",
  "location",
  "sequence",
  "position",
  "contribution",
  "alternativeContribution",
  "overlay",
]);
const PROMPT_PLACE_KEYS: ReadonlySet<string> = new Set([
  "player",
  "location",
  "sequence",
]);
const CONTRIBUTION_KEYS: ReadonlySet<string> = new Set([
  "contribution",
  "alternativeContribution",
]);
const PUBLIC_STATE_KEYS: ReadonlySet<string> = new Set([
  "snapshotId",
  "revision",
  "turn",
  "turnPlayer",
  "phase",
  "layout",
  "players",
  "chain",
]);
const LAYOUT_KEYS: ReadonlySet<string> = new Set(["extraMonsterZones"]);
const PUBLIC_PLAYER_KEYS: ReadonlySet<string> = new Set([
  "player",
  "lifePoints",
  "deckCount",
  "deck",
  "extraDeckCount",
  "handCount",
  "hand",
  "extraDeck",
  "monsters",
  "spellsAndTraps",
  "graveyard",
  "banished",
]);
const PUBLIC_CARD_KEYS: ReadonlySet<string> = new Set([
  "instanceId",
  "code",
  "owner",
  "controller",
  "location",
  "sequence",
  "displayOrder",
  "position",
  "faceUp",
  "counters",
  "overlayMaterials",
]);
const COUNTER_KEYS: ReadonlySet<string> = new Set(["type", "name", "count"]);
const OVERLAY_MATERIAL_KEYS: ReadonlySet<string> = new Set([
  "instanceId",
  "code",
  "identityVisible",
  "sequence",
]);
const CHAIN_LINK_KEYS: ReadonlySet<string> = new Set([
  "index",
  "controller",
  "sourceIdentityVisible",
  "sourceInstanceId",
  "sourceCard",
  "label",
  "description",
  "phase",
  "outcome",
  "targets",
]);
const CHAIN_TARGET_KEYS: ReadonlySet<string> = new Set([
  "identityVisible",
  "controller",
  "location",
  "instanceId",
  "card",
]);
const TURN_STARTED_KEYS: ReadonlySet<string> = new Set([
  "type",
  "player",
  "turn",
]);
const PHASE_CHANGED_KEYS: ReadonlySet<string> = new Set(["type", "phase"]);
const CARD_DRAWN_KEYS: ReadonlySet<string> = new Set([
  "type",
  "player",
  "count",
]);
const CARDS_SHUFFLED_KEYS: ReadonlySet<string> = new Set([
  "type",
  "player",
  "location",
]);
const CARD_MOVED_KEYS: ReadonlySet<string> = new Set([
  "type",
  "card",
  "instanceId",
  "from",
  "to",
]);
const SUMMON_EVENT_KEYS: ReadonlySet<string> = new Set([
  "type",
  "player",
  "card",
]);
const POSITION_CHANGED_KEYS: ReadonlySet<string> = new Set([
  "type",
  "card",
  "position",
]);
const ATTACK_EVENT_KEYS: ReadonlySet<string> = new Set([
  "type",
  "player",
  "direct",
]);
const DAMAGE_RECOVER_KEYS: ReadonlySet<string> = new Set([
  "type",
  "player",
  "amount",
]);
const LP_CHANGED_KEYS: ReadonlySet<string> = new Set([
  "type",
  "player",
  "lifePoints",
]);
const CHAIN_CHANGED_KEYS: ReadonlySet<string> = new Set(["type", "size"]);
const HINT_EVENT_KEYS: ReadonlySet<string> = new Set(["type", "message"]);
const DIAGNOSTICS_TRACE_KEYS: ReadonlySet<string> = new Set([
  "schemaVersion",
  "sensitivity",
  "presetId",
  "snapshotId",
  "seed",
  "coreVersion",
  "revisions",
  "entries",
  "lastMessageType",
  "pendingPromptId",
]);
const DIAGNOSTICS_REVISIONS_KEYS: ReadonlySet<string> = new Set([
  "enginePackage",
  "engineVersion",
  "babelCdb",
  "cardScripts",
  "distribution",
  "activeImageManifestSha256",
]);
const DIAGNOSTICS_ENTRY_KEYS: ReadonlySet<string> = new Set([
  "sequence",
  "kind",
  "status",
  "diagnosticType",
  "messageType",
  "promptId",
  "choiceIds",
  "player",
  "opponentReason",
  "detail",
]);
const DIAGNOSTIC_ENTRY_KINDS: ReadonlySet<string> = new Set([
  "process",
  "message",
  "presentation",
  "prompt",
  "response",
  "result",
  "error",
  "engineDiagnostic",
  "promptDiagnostic",
  "lifecycle",
]);
const RESULT_COMPLETED_KEYS: ReadonlySet<string> = new Set([
  "type",
  "winner",
  "loser",
  "reason",
]);
const RESULT_SURRENDERED_KEYS: ReadonlySet<string> = new Set([
  "type",
  "winner",
  "loser",
]);
const RESULT_UNSUPPORTED_KEYS: ReadonlySet<string> = new Set([
  "type",
  "messageType",
  "detail",
]);
const RESULT_ENGINE_ERROR_KEYS: ReadonlySet<string> = new Set([
  "type",
  "detail",
]);
const DUEL_ERROR_KEYS: ReadonlySet<string> = new Set([
  "code",
  "message",
  "detail",
  "recoverable",
]);
const PLAYER_COUNT_FIELDS = [
  "deckCount",
  "extraDeckCount",
  "handCount",
] as const;
const PLAYER_ZONE_FIELDS = [
  "hand",
  "deck",
  "extraDeck",
  "monsters",
  "spellsAndTraps",
  "graveyard",
  "banished",
] as const;

export interface ParseDuelWorkerEventOptions {
  /** Defaults to `true`. Set `false` only when `value` was freshly deserialized by `postMessage`. */
  readonly clone?: boolean;
}

export class DuelWorkerEventValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DuelWorkerEventValidationError";
  }
}

export function parseDuelWorkerEvent(
  value: unknown,
  options?: ParseDuelWorkerEventOptions,
): DuelWorkerEvent {
  let target: unknown;
  if (options?.clone === false) {
    target = value;
  } else {
    try {
      target = globalThis.structuredClone(value);
    } catch {
      throw invalid("structured clone");
    }
  }
  const event = requireRecord(target, "Worker event");
  switch (event.type) {
    case "ready":
      requireExactKeys(event, READY_EVENT_KEYS, "ready");
      requireTupleVersion(event.coreVersion, "ready.coreVersion");
      if (event.snapshotId !== undefined) {
        const id = requireString(event.snapshotId, "ready.snapshotId", 64);
        if (!/^[a-f0-9]{64}$/.test(id)) throw invalid("ready.snapshotId");
      }
      if (event.activeImageManifestSha256 !== undefined) {
        const digest = requireString(
          event.activeImageManifestSha256,
          "ready.activeImageManifestSha256",
          64,
        );
        if (!/^[a-f0-9]{64}$/.test(digest))
          throw invalid("ready.activeImageManifestSha256");
      }
      break;
    case "loading":
      requireExactKeys(event, LOADING_EVENT_KEYS, "loading");
      requireString(event.stage, "loading.stage", 256);
      if (event.progress !== undefined)
        requireFiniteNumber(event.progress, "loading.progress", 0, 1);
      break;
    case "state":
      requireExactKeys(event, STATE_EVENT_KEYS, "state event");
      validatePublicState(event.state);
      break;
    case "event":
      requireExactKeys(event, PRESENTATION_WRAPPER_KEYS, "presentation event");
      requireSafeInteger(
        event.eventSequence,
        "presentation event.eventSequence",
        1,
        Number.MAX_SAFE_INTEGER,
      );
      validatePresentationEvent(event.event);
      break;
    case "prompt":
      requireExactKeys(event, PROMPT_EVENT_KEYS, "prompt event");
      validatePrompt(event.prompt);
      break;
    case "result":
      requireExactKeys(event, RESULT_EVENT_KEYS, "result event");
      validateResult(event.result);
      break;
    case "diagnostics":
      requireExactKeys(event, DIAGNOSTICS_EVENT_KEYS, "diagnostics event");
      validateDiagnosticTrace(event.trace);
      break;
    case "error":
      requireExactKeys(event, ERROR_EVENT_KEYS, "error event");
      validateDuelError(event.error);
      if (event.canRestore !== undefined)
        requireBoolean(event.canRestore, "error.canRestore");
      break;
    case "restored":
      requireExactKeys(event, TYPE_ONLY_KEYS, "restored event");
      break;
    case "restore_failed":
      requireExactKeys(
        event,
        RESTORE_FAILED_EVENT_KEYS,
        "restore_failed event",
      );
      requireEnum(
        event.reason,
        RESTORE_FAILURE_REASONS,
        "restore_failed.reason",
      );
      if (event.detail !== undefined)
        requireString(
          event.detail,
          "restore_failed.detail",
          MAXIMUM_TEXT_LENGTH,
        );
      break;
    case "disposed":
      requireExactKeys(event, DISPOSED_EVENT_KEYS, "disposed");
      requireBoolean(event.clean, "disposed.clean");
      break;
    default:
      throw invalid("type");
  }
  return target as DuelWorkerEvent;
}

function validatePrompt(value: unknown): void {
  const prompt = requireRecord(value, "Worker prompt");
  requireExactKeys(prompt, PROMPT_KEYS, "prompt");
  requireString(prompt.id, "prompt.id", MAXIMUM_ID_LENGTH);
  if (
    typeof prompt.kind !== "string" ||
    !PROMPT_KINDS.has(prompt.kind as PromptKind)
  )
    throw invalid("prompt.kind");
  requirePlayer(prompt.player, "prompt.player");
  if (prompt.player !== 0) throw invalid("prompt.player privacy");
  requireString(prompt.title, "prompt.title", MAXIMUM_TEXT_LENGTH);
  if (prompt.message !== undefined)
    requireString(prompt.message, "prompt.message", MAXIMUM_TEXT_LENGTH);
  if (prompt.contextCard !== undefined)
    validatePromptCard(prompt.contextCard, "prompt.contextCard");
  const choices = requireArray(
    prompt.choices,
    "prompt.choices",
    prompt.kind === "announceCard"
      ? MAXIMUM_ANNOUNCEMENT_CHOICES
      : MAXIMUM_CHOICES,
  );
  const choiceIds = new Set<string>();
  for (let index = 0; index < choices.length; index += 1) {
    const choice = choices[index];
    if (typeof choice !== "object" || choice === null || Array.isArray(choice))
      throw new DuelWorkerEventValidationError(
        `prompt.choices[${index}] must be an object`,
      );
    const record = choice as Readonly<Record<string, unknown>>;
    for (const key in record) {
      if (Object.hasOwn(record, key) && !PROMPT_CHOICE_KEYS.has(key))
        throw invalid(`prompt.choices[${index}].${key}`);
    }
    const id = record.id;
    if (
      typeof id !== "string" ||
      id.length === 0 ||
      id.length > MAXIMUM_ID_LENGTH
    )
      throw invalid(`prompt.choices[${index}].id`);
    if (choiceIds.has(id)) throw invalid("duplicate prompt choice ID");
    choiceIds.add(id);
    const label = record.label;
    if (
      typeof label !== "string" ||
      label.length === 0 ||
      label.length > MAXIMUM_TEXT_LENGTH
    )
      throw invalid(`prompt.choices[${index}].label`);
    const action = record.action;
    if (typeof action !== "string" || !CHOICE_ACTIONS.has(action))
      throw invalid(`prompt.choices[${index}].action`);
    if (record.card !== undefined)
      validatePromptCard(record.card, `prompt.choices[${index}].card`);
    if (record.place !== undefined)
      validatePromptPlace(record.place, `prompt.choices[${index}].place`);
    const choiceValue = record.value;
    if (choiceValue !== undefined) {
      if (typeof choiceValue === "string") {
        if (
          choiceValue.length === 0 ||
          choiceValue.length > MAXIMUM_TEXT_LENGTH
        )
          throw invalid(`prompt.choices[${index}].value`);
      } else if (
        typeof choiceValue !== "number" ||
        !Number.isFinite(choiceValue)
      )
        throw invalid(`prompt.choices[${index}].value`);
    }
    if (record.selected !== undefined && typeof record.selected !== "boolean")
      throw invalid(`prompt.choices[${index}].selected`);
    const allocMax = record.allocationMaximum;
    if (
      allocMax !== undefined &&
      (!Number.isSafeInteger(allocMax) ||
        (allocMax as number) < 0 ||
        (allocMax as number) > MAXIMUM_CHOICES)
    )
      throw invalid(`prompt.choices[${index}].allocationMaximum`);
  }
  const minimum = requireSafeInteger(
    prompt.minimum,
    "prompt.minimum",
    0,
    MAXIMUM_CHOICES,
  );
  const maximum = requireSafeInteger(
    prompt.maximum,
    "prompt.maximum",
    0,
    MAXIMUM_CHOICES,
  );
  if (minimum > maximum) throw invalid("prompt selection bounds");
  requireBoolean(prompt.cancelable, "prompt.cancelable");
  requireBoolean(prompt.ordered, "prompt.ordered");
  if (prompt.requiredTotal !== undefined)
    requireSafeInteger(
      prompt.requiredTotal,
      "prompt.requiredTotal",
      0,
      Number.MAX_SAFE_INTEGER,
    );
  if (
    prompt.sumMode !== undefined &&
    prompt.sumMode !== "exact" &&
    prompt.sumMode !== "atLeast"
  )
    throw invalid("prompt.sumMode");
  if (prompt.mandatoryContributions !== undefined) {
    const contributions = requireArray(
      prompt.mandatoryContributions,
      "prompt.mandatoryContributions",
      MAXIMUM_CHOICES,
    );
    for (let index = 0; index < contributions.length; index += 1) {
      validateContribution(
        contributions[index],
        `prompt.mandatoryContributions[${index}]`,
      );
    }
  }
}

function validatePromptCard(value: unknown, label: string): void {
  const card = requireRecord(value, label);
  requireExactKeys(card, PROMPT_CARD_KEYS, label);
  requireString(card.instanceId, `${label}.instanceId`, MAXIMUM_ID_LENGTH);
  if (card.code !== undefined)
    requireSafeInteger(card.code, `${label}.code`, 1, Number.MAX_SAFE_INTEGER);
  if (card.name !== undefined)
    requireString(card.name, `${label}.name`, MAXIMUM_TEXT_LENGTH);
  if (card.description !== undefined)
    requireString(
      card.description,
      `${label}.description`,
      MAXIMUM_TEXT_LENGTH,
      true,
    );
  requirePlayer(card.controller, `${label}.controller`);
  requireEnum(card.location, LOCATIONS, `${label}.location`);
  requireSafeInteger(card.sequence, `${label}.sequence`, 0, 255);
  if (Object.hasOwn(card, "overlay") && card.overlay !== true)
    throw invalid(`${label}.overlay`);
  if (card.position !== undefined)
    requireEnum(card.position, POSITIONS, `${label}.position`);
  if (card.contribution !== undefined)
    requireSafeInteger(
      card.contribution,
      `${label}.contribution`,
      0,
      Number.MAX_SAFE_INTEGER,
    );
  if (card.alternativeContribution !== undefined)
    requireSafeInteger(
      card.alternativeContribution,
      `${label}.alternativeContribution`,
      0,
      Number.MAX_SAFE_INTEGER,
    );
  const concealedOpponentCard =
    card.controller === 1 &&
    (card.location === "deck" ||
      card.location === "extra" ||
      card.location === "hand" ||
      card.position === "faceDownAttack" ||
      card.position === "faceDownDefense");
  if (
    concealedOpponentCard &&
    (card.code !== undefined ||
      card.name !== undefined ||
      card.description !== undefined)
  )
    throw invalid(`${label}.identity privacy`);
}

function validatePromptPlace(value: unknown, label: string): void {
  const place = requireRecord(value, label);
  requireExactKeys(place, PROMPT_PLACE_KEYS, label);
  requirePlayer(place.player, `${label}.player`);
  requireEnum(place.location, PLACE_LOCATIONS, `${label}.location`);
  requireSafeInteger(place.sequence, `${label}.sequence`, 0, 255);
}

function validateContribution(value: unknown, label: string): void {
  const contribution = requireRecord(value, label);
  requireExactKeys(contribution, CONTRIBUTION_KEYS, label);
  requireSafeInteger(
    contribution.contribution,
    `${label}.contribution`,
    0,
    Number.MAX_SAFE_INTEGER,
  );
  if (contribution.alternativeContribution !== undefined)
    requireSafeInteger(
      contribution.alternativeContribution,
      `${label}.alternativeContribution`,
      0,
      Number.MAX_SAFE_INTEGER,
    );
}

function validatePublicState(value: unknown): void {
  const state = requireRecord(value, "Worker state");
  requireExactKeys(state, PUBLIC_STATE_KEYS, "state");
  requireString(state.snapshotId, "state.snapshotId", MAXIMUM_ID_LENGTH);
  requireSafeInteger(
    state.revision,
    "state.revision",
    0,
    Number.MAX_SAFE_INTEGER,
  );
  requireSafeInteger(state.turn, "state.turn", 0, Number.MAX_SAFE_INTEGER);
  requirePlayer(state.turnPlayer, "state.turnPlayer");
  requireEnum(state.phase, PHASES, "state.phase");
  const layout = requireRecord(state.layout, "state.layout");
  requireExactKeys(layout, LAYOUT_KEYS, "state.layout");
  if (typeof layout.extraMonsterZones !== "boolean")
    throw invalid("state.layout.extraMonsterZones");
  const players = requireArray(state.players, "state.players", 2);
  if (players.length !== 2) throw invalid("state.players length");
  const instances = {
    count: 0,
    counterCount: 0,
    textUnits: 0,
    ids: new Set<string>(),
  };
  for (let index = 0; index < players.length; index += 1) {
    validatePublicPlayer(players[index], index, instances);
  }
  if (instances.count > MAXIMUM_PUBLIC_CARDS)
    throw invalid("state physical card instance limit");
  if (instances.counterCount > MAXIMUM_STATE_COUNTERS)
    throw invalid("state counter entry limit");
  const firstPlayer = requireRecord(players[0], "state.players[0]");
  const secondPlayer = requireRecord(players[1], "state.players[1]");
  if (firstPlayer.player !== 0 || secondPlayer.player !== 1)
    throw invalid("state.players order");
  if (!Array.isArray(secondPlayer.hand) || secondPlayer.hand.length !== 0)
    throw invalid("state.players[1].hand privacy");
  const chain = requireArray(state.chain, "state.chain", MAXIMUM_CHAIN_LINKS);
  for (let index = 0; index < chain.length; index += 1) {
    validateChainLink(chain[index], index, instances);
  }
  if (instances.textUnits > MAXIMUM_STATE_TEXT_UNITS)
    throw invalid("state text limit");
}

interface PublicInstanceValidation {
  count: number;
  counterCount: number;
  textUnits: number;
  readonly ids: Set<string>;
}

function validatePublicPlayer(
  value: unknown,
  index: number,
  instances: PublicInstanceValidation,
): void {
  const label = index === 0 ? "state.players[0]" : "state.players[1]";
  const player = requireRecord(value, label);
  requireExactKeys(player, PUBLIC_PLAYER_KEYS, label);
  requirePlayer(player.player, `${label}.player`);
  requireSafeInteger(
    player.lifePoints,
    `${label}.lifePoints`,
    0,
    Number.MAX_SAFE_INTEGER,
  );
  for (let i = 0; i < PLAYER_COUNT_FIELDS.length; i += 1) {
    const count = PLAYER_COUNT_FIELDS[i]!;
    const rawCount = player[count];
    if (
      !Number.isSafeInteger(rawCount) ||
      (rawCount as number) < 0 ||
      (rawCount as number) > MAXIMUM_PUBLIC_CARDS
    )
      throw invalid(`${label}.${count}`);
  }
  for (let z = 0; z < PLAYER_ZONE_FIELDS.length; z += 1) {
    const zone = PLAYER_ZONE_FIELDS[z]!;
    const rawZone = player[zone];
    if (!Array.isArray(rawZone)) throw invalid(`${label}.${zone}`);
    if (rawZone.length > MAXIMUM_PUBLIC_CARDS)
      throw invalid(`${label}.${zone} length`);
    for (let cardIndex = 0; cardIndex < rawZone.length; cardIndex += 1) {
      if (!Object.hasOwn(rawZone, cardIndex))
        throw invalid(`${label}.${zone} dense array`);
      const card = rawZone[cardIndex];
      const record = validatePublicCard(
        card,
        label,
        zone,
        cardIndex,
        instances,
      );
      if (record.controller !== index)
        throw invalid(`${label}.${zone}[${cardIndex}].controller`);
      const validLocation =
        (zone === "hand" && record.location === "hand") ||
        (zone === "deck" && record.location === "deck") ||
        (zone === "extraDeck" && record.location === "extra") ||
        (zone === "monsters" && record.location === "monster") ||
        (zone === "spellsAndTraps" &&
          (record.location === "spellTrap" || record.location === "field")) ||
        (zone === "graveyard" && record.location === "graveyard") ||
        (zone === "banished" && record.location === "banished");
      if (!validLocation)
        throw invalid(`${label}.${zone}[${cardIndex}].location`);
      /* `displayOrder` addresses the eye and only the hand has one. */
      if (zone !== "hand" && record.displayOrder !== undefined)
        throw invalid(`${label}.${zone}[${cardIndex}].displayOrder`);
      if (zone === "deck" && record.sequence !== cardIndex)
        throw invalid(`${label}.${zone}[${cardIndex}].sequence order`);
      if (zone === "deck" && record.owner !== index)
        throw invalid(`${label}.${zone}[${cardIndex}].owner`);
      if (zone === "extraDeck" && record.owner !== index)
        throw invalid(`${label}.${zone}[${cardIndex}].owner`);
      if (zone === "extraDeck" && index === 0 && record.sequence !== cardIndex)
        throw invalid(`${label}.${zone}[${cardIndex}].sequence order`);
      if (index === 1) {
        const concealed =
          record.position === "faceDownAttack" ||
          record.position === "faceDownDefense";
        const projectorAttestedFixedCard =
          zone === "monsters" || zone === "spellsAndTraps";
        if (
          concealed &&
          record.code !== undefined &&
          !projectorAttestedFixedCard
        )
          throw invalid(`${label}.${zone}[${cardIndex}].code privacy`);
      }
    }
  }
  const deck = player.deck as readonly unknown[];
  if (deck.length !== player.deckCount) throw invalid(`${label}.deck count`);
  const extraDeck = player.extraDeck as readonly unknown[];
  if (extraDeck.length > (player.extraDeckCount as number))
    throw invalid(`${label}.extraDeck count`);
  if (index === 0 && extraDeck.length !== player.extraDeckCount)
    throw invalid(`${label}.extraDeck complete own collection`);
}

function validatePublicCard(
  value: unknown,
  playerLabel: string,
  zone: string,
  cardIndex: number,
  instances: PublicInstanceValidation,
): Readonly<Record<string, unknown>> {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    throw new DuelWorkerEventValidationError(
      `${playerLabel}.${zone}[${cardIndex}] must be an object`,
    );
  const card = value as Readonly<Record<string, unknown>>;
  for (const key in card) {
    if (Object.hasOwn(card, key) && !PUBLIC_CARD_KEYS.has(key))
      throw invalid(`${playerLabel}.${zone}[${cardIndex}].${key}`);
  }
  const instanceId = card.instanceId;
  if (
    typeof instanceId !== "string" ||
    instanceId.length === 0 ||
    instanceId.length > MAXIMUM_ID_LENGTH
  )
    throw invalid(`${playerLabel}.${zone}[${cardIndex}].instanceId`);
  instances.count += 1;
  if (instances.ids.has(instanceId))
    throw invalid(`${playerLabel}.${zone}[${cardIndex}].instanceId duplicate`);
  instances.ids.add(instanceId);
  if (card.code !== undefined) {
    if (
      !Number.isSafeInteger(card.code) ||
      (card.code as number) < 1 ||
      (card.code as number) > Number.MAX_SAFE_INTEGER
    )
      throw invalid(`${playerLabel}.${zone}[${cardIndex}].code`);
  }
  if (card.owner !== 0 && card.owner !== 1)
    throw invalid(`${playerLabel}.${zone}[${cardIndex}].owner`);
  if (card.controller !== 0 && card.controller !== 1)
    throw invalid(`${playerLabel}.${zone}[${cardIndex}].controller`);
  if (typeof card.location !== "string" || !LOCATIONS.has(card.location))
    throw invalid(`${playerLabel}.${zone}[${cardIndex}].location`);
  if (
    !Number.isSafeInteger(card.sequence) ||
    (card.sequence as number) < 0 ||
    (card.sequence as number) > 255
  )
    throw invalid(`${playerLabel}.${zone}[${cardIndex}].sequence`);
  /* Unlike `sequence`, this counts every arrival in a hand across the whole
     duel, so it is not bounded by the hand's size. */
  if (card.displayOrder !== undefined) {
    if (
      !Number.isSafeInteger(card.displayOrder) ||
      (card.displayOrder as number) < 0 ||
      (card.displayOrder as number) > Number.MAX_SAFE_INTEGER
    )
      throw invalid(`${playerLabel}.${zone}[${cardIndex}].displayOrder`);
  }
  if (typeof card.position !== "string" || !POSITIONS.has(card.position))
    throw invalid(`${playerLabel}.${zone}[${cardIndex}].position`);
  if (typeof card.faceUp !== "boolean")
    throw invalid(`${playerLabel}.${zone}[${cardIndex}].faceUp`);
  const expectedFaceUp =
    card.position === "faceUpAttack" || card.position === "faceUpDefense";
  if (card.faceUp !== expectedFaceUp)
    throw invalid(
      `${playerLabel}.${zone}[${cardIndex}].faceUp position consistency`,
    );
  const counters = card.counters;
  if (!Array.isArray(counters))
    throw invalid(`${playerLabel}.${zone}[${cardIndex}].counters`);
  if (counters.length > MAXIMUM_COUNTERS_PER_CARD)
    throw invalid(`${playerLabel}.${zone}[${cardIndex}].counters length`);
  let previousCounterType = 0;
  for (let i = 0; i < counters.length; i += 1) {
    if (!Object.hasOwn(counters, i))
      throw invalid(
        `${playerLabel}.${zone}[${cardIndex}].counters dense array`,
      );
    const counterLabel = `${playerLabel}.${zone}[${cardIndex}].counters[${i}]`;
    const record = requireRecord(counters[i], counterLabel);
    requireExactKeys(record, COUNTER_KEYS, counterLabel);
    requireSafeInteger(record.type, `${counterLabel}.type`, 1, 0xffff);
    if ((record.type as number) <= previousCounterType)
      throw invalid(`${counterLabel}.type order`);
    previousCounterType = record.type as number;
    requireString(
      record.name,
      `${counterLabel}.name`,
      MAXIMUM_COUNTER_NAME_LENGTH,
    );
    if (
      (record.name as string).length === 0 ||
      (record.name as string).trim() !== record.name
    )
      throw invalid(`${counterLabel}.name`);
    requireSafeInteger(record.count, `${counterLabel}.count`, 1, 0xffff);
    instances.counterCount += 1;
    instances.textUnits += (record.name as string).length;
  }
  const materials = card.overlayMaterials;
  if (!Array.isArray(materials))
    throw invalid(`${playerLabel}.${zone}[${cardIndex}].overlayMaterials`);
  if (materials.length > MAXIMUM_PUBLIC_CARDS)
    throw invalid(
      `${playerLabel}.${zone}[${cardIndex}].overlayMaterials length`,
    );
  for (let i = 0; i < materials.length; i += 1) {
    if (!Object.hasOwn(materials, i))
      throw invalid(
        `${playerLabel}.${zone}[${cardIndex}].overlayMaterials dense array`,
      );
    validateOverlayMaterial(
      materials[i],
      `${playerLabel}.${zone}[${cardIndex}].overlayMaterials[${i}]`,
      instances,
      i,
    );
  }
  return card;
}

function validateOverlayMaterial(
  value: unknown,
  label: string,
  instances: PublicInstanceValidation,
  expectedSequence: number,
): void {
  const material = requireRecord(value, label);
  requireExactKeys(material, OVERLAY_MATERIAL_KEYS, label);
  requireString(material.instanceId, `${label}.instanceId`, MAXIMUM_ID_LENGTH);
  recordPublicInstance(material.instanceId, label, instances);
  requireSafeInteger(
    material.code,
    `${label}.code`,
    1,
    Number.MAX_SAFE_INTEGER,
  );
  requireBoolean(material.identityVisible, `${label}.identityVisible`);
  requireSafeInteger(material.sequence, `${label}.sequence`, 0, 255);
  if (material.sequence !== expectedSequence)
    throw invalid(`${label}.sequence order`);
}

function recordPublicInstance(
  value: unknown,
  label: string,
  instances: PublicInstanceValidation,
): void {
  const id = value as string;
  instances.count += 1;
  if (instances.ids.has(id)) throw invalid(`${label}.instanceId duplicate`);
  instances.ids.add(id);
}

function validateChainLink(
  value: unknown,
  index: number,
  instances: PublicInstanceValidation,
): void {
  const label = `state.chain[${index}]`;
  const link = requireRecord(value, label);
  requireExactKeys(link, CHAIN_LINK_KEYS, label);
  requireSafeInteger(link.index, `${label}.index`, 1, MAXIMUM_CHAIN_LINKS);
  if (link.index !== index + 1) throw invalid(`${label}.index order`);
  requirePlayer(link.controller, `${label}.controller`);
  requireBoolean(link.sourceIdentityVisible, `${label}.sourceIdentityVisible`);
  if (link.sourceInstanceId !== undefined)
    requireString(
      link.sourceInstanceId,
      `${label}.sourceInstanceId`,
      MAXIMUM_ID_LENGTH,
    );
  if (link.sourceCard !== undefined)
    requireSafeInteger(
      link.sourceCard,
      `${label}.sourceCard`,
      1,
      Number.MAX_SAFE_INTEGER,
    );
  requireString(link.label, `${label}.label`, MAXIMUM_TEXT_LENGTH);
  if (
    (link.label as string).length === 0 ||
    (link.label as string).trim() !== link.label
  )
    throw invalid(`${label}.label`);
  if (link.description !== undefined) {
    requireString(
      link.description,
      `${label}.description`,
      MAXIMUM_TEXT_LENGTH,
    );
    if (
      (link.description as string).length === 0 ||
      (link.description as string).trim() !== link.description
    )
      throw invalid(`${label}.description`);
  }
  requireEnum(link.phase, CHAIN_PHASES, `${label}.phase`);
  requireEnum(link.outcome, CHAIN_OUTCOMES, `${label}.outcome`);
  if (link.sourceIdentityVisible === true) {
    if (link.sourceInstanceId === undefined || link.sourceCard === undefined)
      throw invalid(`${label}.visible source identity`);
  } else if (
    link.sourceInstanceId !== undefined ||
    link.sourceCard !== undefined ||
    link.description !== undefined ||
    link.label !== "Card effect"
  ) {
    throw invalid(`${label}.hidden source identity`);
  }
  if (link.targets !== undefined) {
    const targets = requireArray(
      link.targets,
      `${label}.targets`,
      MAXIMUM_CHAIN_TARGETS,
    );
    for (let targetIndex = 0; targetIndex < targets.length; targetIndex += 1) {
      validateChainTarget(
        targets[targetIndex],
        `${label}.targets[${targetIndex}]`,
      );
    }
  }
  instances.textUnits +=
    (link.label as string).length +
    (link.description === undefined ? 0 : (link.description as string).length);
}

function validateChainTarget(value: unknown, label: string): void {
  const target = requireRecord(value, label);
  requireExactKeys(target, CHAIN_TARGET_KEYS, label);
  requireBoolean(target.identityVisible, `${label}.identityVisible`);
  requirePlayer(target.controller, `${label}.controller`);
  requireEnum(target.location, LOCATIONS, `${label}.location`);
  if (target.identityVisible === true) {
    requireString(target.instanceId, `${label}.instanceId`, MAXIMUM_ID_LENGTH);
    requireSafeInteger(
      target.card,
      `${label}.card`,
      1,
      Number.MAX_SAFE_INTEGER,
    );
    return;
  }
  /* A hidden target may not smuggle its identity through: no instance handle,
     no code. The prompt line says a face-down card was targeted and nothing
     more. */
  if (target.instanceId !== undefined || target.card !== undefined)
    throw invalid(`${label}.hidden target identity`);
}

function validatePresentationEvent(value: unknown): void {
  const event = requireRecord(value, "Worker presentation event");
  switch (event.type) {
    case "duelStarted":
      requireExactKeys(event, TYPE_ONLY_KEYS, "event.duelStarted");
      return;
    case "turnStarted":
      requireExactKeys(event, TURN_STARTED_KEYS, "event.turnStarted");
      requirePlayer(event.player, "event.player");
      requireSafeInteger(event.turn, "event.turn", 0, Number.MAX_SAFE_INTEGER);
      return;
    case "phaseChanged":
      requireExactKeys(event, PHASE_CHANGED_KEYS, "event.phaseChanged");
      requireEnum(event.phase, PHASES, "event.phase");
      return;
    case "cardDrawn":
      requireExactKeys(event, CARD_DRAWN_KEYS, "event.cardDrawn");
      requirePlayer(event.player, "event.player");
      requireSafeInteger(event.count, "event.count", 0, MAXIMUM_PUBLIC_CARDS);
      return;
    case "cardsShuffled":
      requireExactKeys(event, CARDS_SHUFFLED_KEYS, "event.cardsShuffled");
      requirePlayer(event.player, "event.player");
      if (event.location !== "deck" && event.location !== "hand")
        throw invalid("event.location");
      return;
    case "cardMoved":
      requireExactKeys(event, CARD_MOVED_KEYS, "event.cardMoved");
      validateOptionalCardIdentity(event, "event");
      requireEnum(event.from, LOCATIONS, "event.from");
      requireEnum(event.to, LOCATIONS, "event.to");
      return;
    case "summon":
    case "specialSummon":
    case "flipSummon":
    case "set":
      requireExactKeys(event, SUMMON_EVENT_KEYS, `event.${event.type}`);
      requirePlayer(event.player, "event.player");
      if (event.card !== undefined)
        requireSafeInteger(
          event.card,
          "event.card",
          1,
          Number.MAX_SAFE_INTEGER,
        );
      return;
    case "positionChanged":
      requireExactKeys(event, POSITION_CHANGED_KEYS, "event.positionChanged");
      if (event.card !== undefined)
        requireSafeInteger(
          event.card,
          "event.card",
          1,
          Number.MAX_SAFE_INTEGER,
        );
      requireEnum(event.position, POSITIONS, "event.position");
      return;
    case "attack":
      requireExactKeys(event, ATTACK_EVENT_KEYS, "event.attack");
      requirePlayer(event.player, "event.player");
      requireBoolean(event.direct, "event.direct");
      return;
    case "damage":
    case "recover":
      requireExactKeys(event, DAMAGE_RECOVER_KEYS, `event.${event.type}`);
      requirePlayer(event.player, "event.player");
      requireSafeInteger(
        event.amount,
        "event.amount",
        0,
        Number.MAX_SAFE_INTEGER,
      );
      return;
    case "lifePointsChanged":
      requireExactKeys(event, LP_CHANGED_KEYS, "event.lifePointsChanged");
      requirePlayer(event.player, "event.player");
      requireSafeInteger(
        event.lifePoints,
        "event.lifePoints",
        0,
        Number.MAX_SAFE_INTEGER,
      );
      return;
    case "chainChanged":
      requireExactKeys(event, CHAIN_CHANGED_KEYS, "event.chainChanged");
      requireSafeInteger(event.size, "event.size", 0, MAXIMUM_CHAIN_LINKS);
      return;
    case "hint":
      requireExactKeys(event, HINT_EVENT_KEYS, "event.hint");
      requireString(event.message, "event.message", MAXIMUM_TEXT_LENGTH);
      return;
    default:
      throw invalid("presentation event type");
  }
}

function validateOptionalCardIdentity(
  event: Readonly<Record<string, unknown>>,
  label: string,
): void {
  if (event.card !== undefined)
    requireSafeInteger(event.card, `${label}.card`, 1, Number.MAX_SAFE_INTEGER);
  if (event.instanceId !== undefined)
    requireString(event.instanceId, `${label}.instanceId`, MAXIMUM_ID_LENGTH);
}

function validateDiagnosticTrace(value: unknown): void {
  const trace = requireRecord(value, "Worker diagnostics");
  requireExactKeys(trace, DIAGNOSTICS_TRACE_KEYS, "diagnostics");
  if (trace.schemaVersion !== 2) throw invalid("diagnostics.schemaVersion");
  if (trace.sensitivity !== "contains-production-seed")
    throw invalid("diagnostics.sensitivity");
  const presetId = requireString(
    trace.presetId,
    "diagnostics.presetId",
    MAXIMUM_ID_LENGTH,
  );
  const snapshot = requireString(
    trace.snapshotId,
    "diagnostics.snapshotId",
    MAXIMUM_ID_LENGTH,
  );
  if (!/^[a-f0-9]{64}$/.test(snapshot)) throw invalid("diagnostics.snapshotId");
  const seed = requireArray(trace.seed, "diagnostics.seed", 4);
  if (seed.length !== 4) throw invalid("diagnostics.seed");
  for (let index = 0; index < seed.length; index += 1) {
    const text = requireString(seed[index], `diagnostics.seed[${index}]`, 32);
    if (!/^\d+$/.test(text)) throw invalid(`diagnostics.seed[${index}]`);
  }
  requireTupleVersion(trace.coreVersion, "diagnostics.coreVersion");
  const revisions = requireRecord(trace.revisions, "diagnostics.revisions");
  requireExactKeys(
    revisions,
    DIAGNOSTICS_REVISIONS_KEYS,
    "diagnostics.revisions",
  );
  if (
    revisions.enginePackage !== "ocgcore-wasm" ||
    revisions.engineVersion !== "0.1.2"
  )
    throw invalid("diagnostics.revisions.engine");
  for (const key of [
    "babelCdb",
    "cardScripts",
    "distribution",
    "activeImageManifestSha256",
  ] as const)
    requireString(revisions[key], `diagnostics.revisions.${key}`, 512);
  const entries = requireArray(trace.entries, "diagnostics.entries", 10_000);
  let diagnosticTextUnits = presetId.length + snapshot.length;
  for (let index = 0; index < entries.length; index += 1) {
    const label = `diagnostics.entries[${index}]`;
    const record = requireRecord(entries[index], label);
    requireExactKeys(record, DIAGNOSTICS_ENTRY_KEYS, label);
    requireSafeInteger(
      record.sequence,
      `${label}.sequence`,
      1,
      Number.MAX_SAFE_INTEGER,
    );
    requireEnum(record.kind, DIAGNOSTIC_ENTRY_KINDS, `${label}.kind`);
    if (record.status !== undefined)
      requireSafeInteger(
        record.status,
        `${label}.status`,
        0,
        Number.MAX_SAFE_INTEGER,
      );
    if (record.diagnosticType !== undefined)
      requireSafeInteger(
        record.diagnosticType,
        `${label}.diagnosticType`,
        0,
        Number.MAX_SAFE_INTEGER,
      );
    if (record.messageType !== undefined)
      requireSafeInteger(
        record.messageType,
        `${label}.messageType`,
        0,
        Number.MAX_SAFE_INTEGER,
      );
    if (record.promptId !== undefined)
      diagnosticTextUnits += requireString(
        record.promptId,
        `${label}.promptId`,
        MAXIMUM_ID_LENGTH,
      ).length;
    if (record.choiceIds !== undefined) {
      const choices = requireArray(
        record.choiceIds,
        `${label}.choiceIds`,
        MAXIMUM_CHOICES,
      );
      for (
        let choiceIndex = 0;
        choiceIndex < choices.length;
        choiceIndex += 1
      ) {
        diagnosticTextUnits += requireString(
          choices[choiceIndex],
          `${label}.choiceIds[${choiceIndex}]`,
          MAXIMUM_ID_LENGTH,
        ).length;
      }
    }
    if (record.player !== undefined)
      requirePlayer(record.player, `${label}.player`);
    if (record.opponentReason !== undefined)
      diagnosticTextUnits += requireString(
        record.opponentReason,
        `${label}.opponentReason`,
        256,
      ).length;
    if (record.detail !== undefined)
      diagnosticTextUnits += requireString(
        record.detail,
        `${label}.detail`,
        MAXIMUM_TEXT_LENGTH,
        true,
      ).length;
    if (diagnosticTextUnits > MAXIMUM_DIAGNOSTIC_TEXT_UNITS)
      throw invalid("diagnostics aggregate size");
  }
  if (trace.lastMessageType !== undefined)
    requireSafeInteger(
      trace.lastMessageType,
      "diagnostics.lastMessageType",
      0,
      Number.MAX_SAFE_INTEGER,
    );
  if (trace.pendingPromptId !== undefined)
    requireString(
      trace.pendingPromptId,
      "diagnostics.pendingPromptId",
      MAXIMUM_ID_LENGTH,
    );
}

function validateResult(value: unknown): void {
  const result = requireRecord(value, "Worker result");
  switch (result.type) {
    case "completed":
      requireExactKeys(result, RESULT_COMPLETED_KEYS, "result.completed");
      if (result.winner !== null || result.loser !== null) {
        requirePlayer(result.winner, "result.winner");
        requirePlayer(result.loser, "result.loser");
        if (result.winner === result.loser) throw invalid("result players");
      }
      requireSafeInteger(
        result.reason,
        "result.reason",
        0,
        Number.MAX_SAFE_INTEGER,
      );
      return;
    case "surrendered":
      requireExactKeys(result, RESULT_SURRENDERED_KEYS, "result.surrendered");
      requirePlayer(result.winner, "result.winner");
      requirePlayer(result.loser, "result.loser");
      if (result.winner === result.loser) throw invalid("result players");
      return;
    case "unsupported":
      requireExactKeys(result, RESULT_UNSUPPORTED_KEYS, "result.unsupported");
      requireSafeInteger(
        result.messageType,
        "result.messageType",
        0,
        Number.MAX_SAFE_INTEGER,
      );
      requireString(result.detail, "result.detail", MAXIMUM_TEXT_LENGTH);
      return;
    case "engineError":
      requireExactKeys(result, RESULT_ENGINE_ERROR_KEYS, "result.engineError");
      requireString(result.detail, "result.detail", MAXIMUM_TEXT_LENGTH);
      return;
    default:
      throw invalid("result type");
  }
}

function validateDuelError(value: unknown): void {
  const error = requireRecord(value, "Worker error");
  requireExactKeys(error, DUEL_ERROR_KEYS, "error");
  if (!isDuelErrorCode(error.code)) throw invalid("error.code");
  requireString(error.message, "error.message", MAXIMUM_TEXT_LENGTH);
  requireBoolean(error.recoverable, "error.recoverable");
  if (error.recoverable !== isRecoverableDuelErrorCode(error.code))
    throw invalid("error.recoverable");
  if (error.detail !== undefined) {
    const detail = requireRecord(error.detail, "error.detail");
    if (Object.keys(detail).length > 64) throw invalid("error.detail size");
    for (const [key, detailValue] of Object.entries(detail)) {
      requireString(key, "error.detail key", 256);
      if (
        detailValue !== null &&
        typeof detailValue !== "string" &&
        typeof detailValue !== "number" &&
        typeof detailValue !== "boolean"
      )
        throw invalid(`error.detail.${key}`);
      if (typeof detailValue === "number" && !Number.isFinite(detailValue))
        throw invalid(`error.detail.${key}`);
    }
  }
}

function requireRecord(
  value: unknown,
  label: string,
): Readonly<Record<string, unknown>> {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    throw new DuelWorkerEventValidationError(`${label} must be an object`);
  return value as Readonly<Record<string, unknown>>;
}

function requireArray(
  value: unknown,
  label: string,
  maximum: number,
): readonly unknown[] {
  if (!Array.isArray(value)) throw invalid(label);
  if (value.length > maximum) throw invalid(`${label} length`);
  for (let index = 0; index < value.length; index += 1) {
    if (!Object.hasOwn(value, index)) throw invalid(`${label} dense array`);
  }
  return value;
}

function requireString(
  value: unknown,
  label: string,
  maximum: number,
  allowEmpty = false,
): string {
  if (
    typeof value !== "string" ||
    (!allowEmpty && value.length === 0) ||
    value.length > maximum
  )
    throw invalid(label);
  return value;
}

function requireBoolean(
  value: unknown,
  label: string,
): asserts value is boolean {
  if (typeof value !== "boolean") throw invalid(label);
}

function requirePlayer(value: unknown, label: string): asserts value is 0 | 1 {
  if (value !== 0 && value !== 1) throw invalid(label);
}

function requireSafeInteger(
  value: unknown,
  label: string,
  minimum: number,
  maximum: number,
): number {
  if (
    !Number.isSafeInteger(value) ||
    (value as number) < minimum ||
    (value as number) > maximum
  )
    throw invalid(label);
  return value as number;
}

function requireFiniteNumber(
  value: unknown,
  label: string,
  minimum = -Number.MAX_VALUE,
  maximum = Number.MAX_VALUE,
): number {
  if (
    typeof value !== "number" ||
    !Number.isFinite(value) ||
    value < minimum ||
    value > maximum
  )
    throw invalid(label);
  return value;
}

function requireTupleVersion(value: unknown, label: string): void {
  const tuple = requireArray(value, label, 2);
  if (tuple.length !== 2) throw invalid(label);
  requireSafeInteger(tuple[0], `${label}[0]`, 0, 65_535);
  requireSafeInteger(tuple[1], `${label}[1]`, 0, 65_535);
}

function requireExactKeys(
  value: Readonly<Record<string, unknown>>,
  allowed: ReadonlySet<string>,
  label: string,
): void {
  for (const key in value) {
    if (Object.hasOwn(value, key) && !allowed.has(key))
      throw invalid(`${label}.${key}`);
  }
}

function requireEnum(
  value: unknown,
  allowed: ReadonlySet<string>,
  label: string,
): asserts value is string {
  if (typeof value !== "string" || !allowed.has(value)) throw invalid(label);
}

function invalid(field: string): DuelWorkerEventValidationError {
  return new DuelWorkerEventValidationError(
    `Worker event contains an invalid ${field}`,
  );
}
