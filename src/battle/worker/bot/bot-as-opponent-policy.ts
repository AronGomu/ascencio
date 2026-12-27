import type {
  PlayerPrompt,
  PromptCard,
  PromptChoice,
} from "../../duel/contracts/player-prompt.ts";
import { isPermittedState } from "./actor-observation.ts";
import { bindPromptInstances } from "./prompt-instances.ts";
import type { BotDecisionInput, BotInstance } from "./bot-contract.ts";
import type { OpponentPolicy } from "../opponent/OpponentPolicy.ts";
import { validateBotDecision } from "./validate-bot-decision.ts";

function clonePromptCard(card: PromptCard): PromptCard {
  return { ...card };
}

function clonePromptChoice(choice: PromptChoice): PromptChoice {
  return {
    ...choice,
    ...(choice.card === undefined
      ? {}
      : { card: clonePromptCard(choice.card) }),
    ...(choice.place === undefined ? {} : { place: { ...choice.place } }),
  };
}

function clonePrompt(prompt: PlayerPrompt): PlayerPrompt {
  return {
    ...prompt,
    ...(prompt.contextCard === undefined
      ? {}
      : { contextCard: clonePromptCard(prompt.contextCard) }),
    ...(prompt.mandatoryContributions === undefined
      ? {}
      : {
          mandatoryContributions: prompt.mandatoryContributions.map((c) => ({
            ...c,
          })),
        }),
    choices: prompt.choices.map(clonePromptChoice),
  };
}

function clonePlainValue<T>(value: T): T {
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map(clonePlainValue) as unknown as T;
  const out: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value))
    out[key] = clonePlainValue(entry);
  return out as T;
}

/** Fast structural clone that reuses already deep-frozen `permittedState` objects. */
export function cloneDecisionInput(input: BotDecisionInput): BotDecisionInput {
  const { prompt, observation } = input;
  const publicState =
    observation.publicState === undefined
      ? undefined
      : isPermittedState(observation.publicState)
        ? observation.publicState
        : structuredClone(observation.publicState);
  return {
    prompt: clonePrompt(prompt),
    observation: {
      ...observation,
      ...(publicState === undefined ? {} : { publicState }),
      ...(observation.events === undefined
        ? {}
        : {
            events:
              observation.events.length === 0
                ? []
                : clonePlainValue(observation.events),
          }),
      players: observation.players.map((p) => ({
        ...p,
      })) as unknown as BotDecisionInput["observation"]["players"],
    },
  };
}

/** Both callers use this boundary before PromptRegistry performs engine encoding. */
export function botAsOpponentPolicy(
  bot: BotInstance,
  cloneInput = true,
): OpponentPolicy {
  return {
    choose(prompt, observation) {
      const input = {
        prompt: bindPromptInstances(prompt, observation.publicState),
        observation,
      };
      const decision = bot.decide(
        cloneInput ? cloneDecisionInput(input) : input,
      );
      validateBotDecision(prompt, decision);
      return {
        choiceIds: [...decision.choiceIds],
        reason: decision.reason.code,
        explanation: decision.reason.explanation,
      };
    },
  };
}
