import type { PromptChoice } from "../../duel/contracts/player-prompt.ts";
import type { ActiveDuelDependencies } from "../assets/active-duel-dependencies.ts";
import type { BotModule } from "./bot-contract.ts";
import type { GeneralistStrategy } from "./strategy-contract.ts";
import type { GeneralistSelectionStrategy } from "./generalist-selection-strategy.ts";
import { legalSelection, selectionCounts } from "./legal-selection.ts";
import { validateBotReason } from "./validate-bot-decision.ts";

function attemptKey(kind: string, choice: PromptChoice): string {
  const id = choice.card?.instanceId;
  const val = choice.value;
  return `${kind}\x1f${choice.action}\x1f${id === undefined ? "\x00" : id}\x1f${val === undefined ? "\x00" : val}`;
}

export function createStrategyBotModule(
  dependencies: Pick<ActiveDuelDependencies, "cards">,
  strategy: GeneralistStrategy,
  preferCounts?: GeneralistSelectionStrategy,
): BotModule {
  void dependencies;
  return {
    contractVersion: 1,
    create(configuration) {
      if (Object.keys(configuration).length)
        throw new Error("Generalist bot accepts no configuration keys");
      // Bound repeated actions within a turn/phase. IDs are prompt-local, so use
      // physical instances and semantic actions; no hidden engine data is needed.
      let lastTurn = -1;
      let lastPhase = "";
      const attempts = new Map<string, number>();
      return {
        decide(input) {
          const { prompt, observation } = input;
          if (
            lastTurn !== observation.turn ||
            lastPhase !== observation.phase
          ) {
            if (attempts.size > 0) attempts.clear();
            lastTurn = observation.turn;
            lastPhase = observation.phase;
          }
          const trackAttempts =
            prompt.kind === "idleCommand" || prompt.kind === "battleCommand";
          const checkRepeats = trackAttempts && attempts.size > 0;
          const choices = prompt.choices;

          // Common single-choice fast path avoids ranking/sorting allocations
          // while keeping exact score validation and stable tie-breaking.
          if (
            preferCounts === undefined &&
            choices.length > 0 &&
            !prompt.ordered &&
            prompt.kind !== "selectCounter" &&
            prompt.kind !== "selectSum" &&
            prompt.kind !== "selectTribute" &&
            (prompt.kind === "selectUnselectCard" ||
              (prompt.minimum === 1 &&
                prompt.maximum === 1 &&
                !prompt.cancelable))
          ) {
            let bestChoice = choices[0]!;
            let bestScored = strategy(input, bestChoice);
            if (!Number.isFinite(bestScored.score))
              throw new Error("Strategy score must be finite");
            let bestRepeated =
              checkRepeats &&
              (attempts.get(attemptKey(prompt.kind, bestChoice)) ?? 0) >= 2;
            let bestScore = bestRepeated ? -1e9 : bestScored.score;

            for (let i = 1; i < choices.length; i += 1) {
              const choice = choices[i]!;
              const scored = strategy(input, choice);
              if (!Number.isFinite(scored.score))
                throw new Error("Strategy score must be finite");
              const repeated =
                checkRepeats &&
                (attempts.get(attemptKey(prompt.kind, choice)) ?? 0) >= 2;
              const score = repeated ? -1e9 : scored.score;
              if (score > bestScore) {
                bestScore = score;
                bestChoice = choice;
                bestScored = scored;
                bestRepeated = repeated;
              }
            }
            const reason = bestRepeated
              ? {
                  code: "bounded_repeat",
                  explanation:
                    "All higher-ranked alternatives have exhausted their per-phase attempts.",
                }
              : {
                  code: bestScored.code,
                  explanation: bestScored.explanation,
                };
            validateBotReason(reason);
            if (trackAttempts) {
              const k = attemptKey(prompt.kind, bestChoice);
              attempts.set(k, (attempts.get(k) ?? 0) + 1);
            }
            return { choiceIds: [bestChoice.id], reason };
          }

          const ranked = choices
            .map((choice) => {
              const scored = strategy(input, choice);
              if (!Number.isFinite(scored.score))
                throw new Error("Strategy score must be finite");
              const repeated =
                checkRepeats &&
                (attempts.get(attemptKey(prompt.kind, choice)) ?? 0) >= 2;
              return {
                choice,
                scored,
                score: repeated ? -1e9 : scored.score,
                repeated,
              };
            })
            .sort((a, b) => b.score - a.score);
          const rawCounts = selectionCounts(prompt);
          let counts: readonly number[];
          if (preferCounts === undefined) {
            counts = rawCounts;
          } else {
            const availableCounts = Object.freeze(rawCounts);
            counts = preferCounts(input, availableCounts);
            if (
              counts !== availableCounts &&
              (counts.length !== availableCounts.length ||
                new Set(counts).size !== counts.length ||
                counts.some((count) => !availableCounts.includes(count)))
            )
              throw new Error(
                "Count strategy must return a permutation of offered counts",
              );
          }
          const choiceIds = legalSelection(
            prompt,
            ranked.map((r) => r.choice),
            counts,
          );
          const first =
            choiceIds.length === 0
              ? undefined
              : choiceIds.length === 1
                ? ranked.find((r) => r.choice.id === choiceIds[0])
                : ranked.find((r) => choiceIds.includes(r.choice.id));
          const decision = {
            choiceIds,
            reason: first?.repeated
              ? {
                  code: "bounded_repeat",
                  explanation:
                    "All higher-ranked alternatives have exhausted their per-phase attempts.",
                }
              : first
                ? {
                    code: first.scored.code,
                    explanation: first.scored.explanation,
                  }
                : {
                    code: "empty_selection",
                    explanation: "The prompt permits an empty response.",
                  },
          };
          validateBotReason(decision.reason);
          if (trackAttempts) {
            for (let i = 0; i < choices.length; i += 1) {
              const choice = choices[i]!;
              if (choiceIds.includes(choice.id)) {
                const k = attemptKey(prompt.kind, choice);
                attempts.set(k, (attempts.get(k) ?? 0) + 1);
              }
            }
          }
          return decision;
        },
        sideboard() {
          return {
            exchanges: [],
            reason: {
              code: "retain_deck",
              explanation:
                "The deck-independent baseline retains the declared deck.",
            },
          };
        },
      };
    },
  };
}
