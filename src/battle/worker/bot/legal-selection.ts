import type { ChoiceId } from "../../duel/contracts/ids.ts";
import type {
  PlayerPrompt,
  PromptChoice,
} from "../../duel/contracts/player-prompt.ts";
import { findValidContributionSelectionByCounts } from "../../duel/prompt-sum.ts";

import { allowsEmptyCancellation } from "./validate-bot-decision.ts";

export type RandomSource = () => number;
export function shuffled<T>(values: readonly T[], random: RandomSource): T[] {
  const result = [...values];
  for (let i = result.length - 1; i > 0; i--) {
    const value = random();
    if (!(value >= 0 && value < 1))
      throw new Error("Random source must return [0, 1)");
    const j = Math.floor(value * (i + 1));
    [result[i], result[j]] = [result[j]!, result[i]!];
  }
  return result;
}

function selectCounters(
  choices: readonly PromptChoice[],
  count: number,
  random?: RandomSource,
): ChoiceId[] | null {
  if (!random) {
    const selected: ChoiceId[] = [];
    for (let i = 0; i < choices.length; i += 1) {
      const choice = choices[i]!;
      const cap = choice.allocationMaximum ?? 0;
      if (cap <= 0) continue;
      const take = Math.min(cap, count - selected.length);
      for (let k = 0; k < take; k += 1) selected.push(choice.id);
      if (selected.length === count) return selected;
    }
    return null;
  }

  // Preserve exact Fisher-Yates PRNG draw count, order, and selection parity
  // with `shuffled(available, random)[0]` (verified by bot-experiment parity tests)
  // while avoiding per-step Map/filter allocations.
  const active: { id: ChoiceId; rem: number }[] = [];
  for (let i = 0; i < choices.length; i += 1) {
    const choice = choices[i]!;
    const cap = choice.allocationMaximum ?? 0;
    if (cap > 0) active.push({ id: choice.id, rem: cap });
  }
  const selected = new Array<ChoiceId>(count);
  const scratch: { id: ChoiceId; rem: number }[] = new Array(active.length);
  let filled = 0;
  while (filled < count && active.length > 0) {
    const len = active.length;
    for (let i = 0; i < len; i += 1) scratch[i] = active[i]!;
    for (let i = len - 1; i > 0; i -= 1) {
      const value = random();
      if (!(value >= 0 && value < 1))
        throw new Error("Random source must return [0, 1)");
      const j = Math.floor(value * (i + 1));
      const tmp = scratch[i]!;
      scratch[i] = scratch[j]!;
      scratch[j] = tmp;
    }
    const entry = scratch[0]!;
    selected[filled++] = entry.id;
    entry.rem -= 1;
    if (entry.rem === 0) {
      const idx = active.indexOf(entry);
      if (idx >= 0) active.splice(idx, 1);
    }
  }
  return filled === count ? selected : null;
}

interface TributeNode {
  readonly prev: TributeNode | null;
  readonly id: ChoiceId;
}

function reconstructTribute(node: TributeNode | null): ChoiceId[] {
  const ids: ChoiceId[] = [];
  let current = node;
  while (current !== null) {
    ids.push(current.id);
    current = current.prev;
  }
  ids.reverse();
  return ids;
}

function selectTributeByCounts(
  choices: readonly PromptChoice[],
  target: number,
  counts: readonly number[],
  allowCancel: boolean,
): readonly ChoiceId[] | null {
  let maxCount = -1;
  for (let i = 0; i < counts.length; i += 1) {
    const c = counts[i]!;
    if (c === 0 && allowCancel) {
      if (i === 0) return [];
      continue;
    }
    if (c > maxCount) maxCount = c;
  }
  if (maxCount < 0) return null;

  const cappedMax = Math.min(maxCount, choices.length);
  // Per-count maps preserve exact insertion order for saturating totals.
  const byCount: Map<number, TributeNode | null>[] = Array.from(
    { length: cappedMax + 1 },
    () => new Map<number, TributeNode | null>(),
  );
  byCount[0]!.set(0, null);

  for (let i = 0; i < choices.length; i += 1) {
    const choice = choices[i]!;
    const contrib = choice.card?.contribution ?? 1;
    const upperC = Math.min(i, cappedMax - 1);
    for (let c = upperC; c >= 0; c -= 1) {
      const src = byCount[c]!;
      if (src.size === 0) continue;
      const dst = byCount[c + 1]!;
      for (const [total, node] of src) {
        const nextTotal = total + contrib >= target ? target : total + contrib;
        if (!dst.has(nextTotal)) {
          dst.set(nextTotal, { prev: node, id: choice.id });
        }
      }
    }
  }

  for (let i = 0; i < counts.length; i += 1) {
    const count = counts[i]!;
    if (count === 0 && allowCancel) return [];
    if (count < 0 || count > cappedMax) continue;
    const found = byCount[count]!.get(target);
    if (found !== undefined) return reconstructTribute(found);
  }
  return null;
}

/** Ordered preferences only influence strategy; this layer owns response constraints.
 * Random callers shuffle both candidates and counts, without action priorities.
 */
export function legalSelection(
  prompt: PlayerPrompt,
  choices: readonly PromptChoice[],
  counts: readonly number[],
  random?: RandomSource,
): readonly ChoiceId[] {
  const allowCancel = allowsEmptyCancellation(prompt);
  if (prompt.ordered) {
    for (let i = 0; i < counts.length; i += 1) {
      if (counts[i] === 0 && allowCancel) return [];
      return choices.map((c) => c.id);
    }
    throw new Error(`No legal response for ${prompt.kind}`);
  }
  if (prompt.kind === "selectSum" && prompt.requiredTotal !== undefined) {
    // Handle cancel-first preference before running the sum DP.
    const positivePrefix: number[] = [];
    let cancelIndex = -1;
    for (let i = 0; i < counts.length; i += 1) {
      const c = counts[i]!;
      if (c === 0 && allowCancel) {
        cancelIndex = i;
        break;
      }
      positivePrefix.push(c);
    }
    if (cancelIndex === 0) return [];
    const candidates = choices.map((c) => ({
      contribution: c.card?.contribution ?? 0,
      ...(c.card?.alternativeContribution === undefined
        ? {}
        : { alternativeContribution: c.card.alternativeContribution }),
    }));
    const selection = findValidContributionSelectionByCounts(
      candidates,
      prompt.mandatoryContributions ?? [],
      prompt.requiredTotal,
      prompt.sumMode ?? "exact",
      cancelIndex >= 0 ? positivePrefix : counts,
    );
    if (selection !== null) return selection.map((i) => choices[i]!.id);
    if (cancelIndex >= 0) return [];
    throw new Error(`No legal response for ${prompt.kind}`);
  }
  if (prompt.kind === "selectTribute") {
    const target = prompt.requiredTotal ?? prompt.minimum;
    const selected = selectTributeByCounts(
      choices,
      target,
      counts,
      allowCancel,
    );
    if (selected !== null) return selected;
    throw new Error(`No legal response for ${prompt.kind}`);
  }
  if (prompt.kind === "selectCounter") {
    for (let i = 0; i < counts.length; i += 1) {
      const count = counts[i]!;
      if (count === 0 && allowCancel) return [];
      const selected = selectCounters(choices, count, random);
      if (selected !== null) return selected;
    }
    throw new Error(`No legal response for ${prompt.kind}`);
  }
  for (let i = 0; i < counts.length; i += 1) {
    const count = counts[i]!;
    if (count === 0 && allowCancel) return [];
    if (count <= choices.length) {
      return choices.slice(0, count).map((c) => c.id);
    }
  }
  throw new Error(`No legal response for ${prompt.kind}`);
}

export function selectionCounts(prompt: PlayerPrompt): number[] {
  if (prompt.kind === "selectUnselectCard") return [1];
  const capacity =
    prompt.kind === "selectCounter"
      ? prompt.choices.reduce((n, c) => n + (c.allocationMaximum ?? 0), 0)
      : prompt.choices.length;
  const maximum = Math.min(prompt.maximum, capacity);
  const counts = Array.from(
    { length: Math.max(0, maximum - prompt.minimum + 1) },
    (_, i) => prompt.minimum + i,
  );
  if (allowsEmptyCancellation(prompt) && prompt.minimum > 0) counts.push(0);
  return counts;
}
