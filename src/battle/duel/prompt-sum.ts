import type { PromptContribution } from "./contracts/player-prompt.ts";

export type SumSelectionMode = "exact" | "atLeast";

export function contributionOptions(
  value?: PromptContribution,
): readonly number[] {
  const contribution = value?.contribution ?? 0;
  const alternative = value?.alternativeContribution;
  return alternative === undefined
    ? [contribution]
    : [contribution, alternative];
}

export function isValidContributionTotal(
  options: readonly (readonly number[])[],
  target: number,
  mode: SumSelectionMode,
): boolean {
  if (
    options.length === 0 ||
    options.some((values) => values.every((value) => value <= 0))
  )
    return false;
  if (mode === "atLeast") {
    const minimums = options.map((values) => Math.min(...values));
    const maximum = options.reduce(
      (total, values) => total + Math.max(...values),
      0,
    );
    const minimum = minimums.reduce((total, value) => total + value, 0);
    return maximum >= target && minimum - Math.min(...minimums) < target;
  }

  let totals = new Set([0]);
  for (const values of options) {
    totals = new Set(
      [...totals].flatMap((total) =>
        values
          .map((value) => total + value)
          .filter((candidate) => candidate <= target),
      ),
    );
  }
  return totals.has(target);
}

export function findValidContributionSelection(
  candidates: readonly PromptContribution[],
  mandatory: readonly PromptContribution[],
  target: number,
  mode: SumSelectionMode,
  minimum: number,
  maximum: number,
): readonly number[] | null {
  return mode === "exact"
    ? findExactSelection(candidates, mandatory, target, minimum, maximum)
    : findAtLeastSelection(candidates, mandatory, target, minimum, maximum);
}

/** Single-pass DP returning the first satisfiable selection in `counts` preference order. */
export function findValidContributionSelectionByCounts(
  candidates: readonly PromptContribution[],
  mandatory: readonly PromptContribution[],
  target: number,
  mode: SumSelectionMode,
  counts: readonly number[],
): readonly number[] | null {
  if (counts.length === 0) return null;
  if (counts.length === 1) {
    const count = counts[0]!;
    return findValidContributionSelection(
      candidates,
      mandatory,
      target,
      mode,
      count,
      count,
    );
  }
  return mode === "exact"
    ? findExactSelectionForCounts(candidates, mandatory, target, counts)
    : findAtLeastSelectionForCounts(candidates, mandatory, target, counts);
}

interface SelectionNode {
  readonly prev: SelectionNode | null;
  readonly index: number;
}

function reconstructSelection(node: SelectionNode | null): number[] {
  const result: number[] = [];
  let current = node;
  while (current !== null) {
    result.push(current.index);
    current = current.prev;
  }
  result.reverse();
  return result;
}

function computeSuffixMax(candidates: readonly PromptContribution[]): number[] {
  const suffix = new Array<number>(candidates.length + 1);
  suffix[candidates.length] = 0;
  for (let i = candidates.length - 1; i >= 0; i -= 1) {
    const c = candidates[i]!;
    const best =
      c.alternativeContribution === undefined
        ? c.contribution
        : Math.max(c.contribution, c.alternativeContribution);
    suffix[i] = suffix[i + 1]! + (best > 0 ? best : 0);
  }
  return suffix;
}

function runExactDp(
  candidates: readonly PromptContribution[],
  mandatory: readonly PromptContribution[],
  target: number,
  minCount: number,
  maxCount: number,
): Map<number, SelectionNode | null>[] {
  const cappedMax = Math.min(Math.max(0, maxCount), candidates.length);
  const byCount: Map<number, SelectionNode | null>[] = Array.from(
    { length: cappedMax + 1 },
    () => new Map<number, SelectionNode | null>(),
  );
  for (const total of possibleMandatoryTotals(mandatory, target)) {
    byCount[0]!.set(total, null);
  }
  if (cappedMax === 0) return byCount;

  const suffixMax = computeSuffixMax(candidates);
  const totalCandidates = candidates.length;

  for (let index = 0; index < totalCandidates; index += 1) {
    const candidate = candidates[index]!;
    const c1 = candidate.contribution;
    const c2 = candidate.alternativeContribution;
    const hasC1 = c1 > 0;
    const hasC2 = c2 !== undefined && c2 > 0 && c2 !== c1;
    if (!hasC1 && !hasC2) continue;

    const remMax = suffixMax[index + 1]!;
    const remCards = totalCandidates - 1 - index;
    const upperC = Math.min(index, cappedMax - 1);

    for (let c = upperC; c >= 0; c -= 1) {
      if (c + 1 + remCards < minCount) break;
      const src = byCount[c]!;
      if (src.size === 0) continue;
      const dst = byCount[c + 1]!;
      for (const [total, node] of src) {
        if (hasC1) {
          const nextTotal = total + c1;
          if (
            nextTotal <= target &&
            nextTotal + remMax >= target &&
            !dst.has(nextTotal)
          ) {
            dst.set(nextTotal, { prev: node, index });
          }
        }
        if (hasC2) {
          const nextTotal = total + c2!;
          if (
            nextTotal <= target &&
            nextTotal + remMax >= target &&
            !dst.has(nextTotal)
          ) {
            dst.set(nextTotal, { prev: node, index });
          }
        }
      }
    }
  }
  return byCount;
}

function findExactSelection(
  candidates: readonly PromptContribution[],
  mandatory: readonly PromptContribution[],
  target: number,
  minimum: number,
  maximum: number,
): readonly number[] | null {
  if (maximum < 0 || minimum > maximum) return null;
  const byCount = runExactDp(candidates, mandatory, target, minimum, maximum);
  const limit = Math.min(maximum, byCount.length - 1);
  for (let count = Math.max(0, minimum); count <= limit; count += 1) {
    const node = byCount[count]!.get(target);
    if (node !== undefined) return reconstructSelection(node);
  }
  return null;
}

function findExactSelectionForCounts(
  candidates: readonly PromptContribution[],
  mandatory: readonly PromptContribution[],
  target: number,
  counts: readonly number[],
): readonly number[] | null {
  let minCount = Infinity;
  let maxCount = -1;
  for (let i = 0; i < counts.length; i += 1) {
    const c = counts[i]!;
    if (c >= 0) {
      if (c < minCount) minCount = c;
      if (c > maxCount) maxCount = c;
    }
  }
  if (maxCount < 0) return null;
  const byCount = runExactDp(candidates, mandatory, target, minCount, maxCount);
  for (let i = 0; i < counts.length; i += 1) {
    const count = counts[i]!;
    if (count < 0 || count >= byCount.length) continue;
    const node = byCount[count]!.get(target);
    if (node !== undefined) return reconstructSelection(node);
  }
  return null;
}

function possibleMandatoryTotals(
  mandatory: readonly PromptContribution[],
  target: number,
): ReadonlySet<number> {
  let totals = new Set([0]);
  for (const contribution of mandatory) {
    totals = new Set(
      [...totals].flatMap((total) =>
        contributionOptions(contribution)
          .map((value) => total + value)
          .filter((candidate) => candidate <= target),
      ),
    );
  }
  return totals;
}

interface AtLeastNode {
  readonly prev: AtLeastNode | null;
  readonly index: number;
  readonly count: number;
  readonly minimum: number;
  readonly maximum: number;
  readonly smallest: number;
}

function reconstructAtLeast(node: AtLeastNode | null): number[] {
  const result: number[] = [];
  let current = node;
  while (current !== null && current.index >= 0) {
    result.push(current.index);
    current = current.prev;
  }
  result.reverse();
  return result;
}

const TWO_PAIR_RADIX = 67_108_864; // 2^26 -> (2^26)^2 = 2^52 < MAX_SAFE_INTEGER
const THREE_TRIPLE_RADIX = 131_072; // 2^17 -> (2^17)^3 = 2^51 < MAX_SAFE_INTEGER

function atLeastPackedKey(
  minimum: number,
  clampedMax: number,
  smallest: number,
  noAlternative: boolean,
): number | string {
  if (noAlternative) {
    if (
      minimum >= 0 &&
      minimum < TWO_PAIR_RADIX &&
      (smallest === Infinity ||
        (smallest >= 0 && smallest < TWO_PAIR_RADIX - 1))
    ) {
      return (
        minimum * TWO_PAIR_RADIX +
        (smallest === Infinity ? TWO_PAIR_RADIX - 1 : smallest)
      );
    }
    return `${minimum}:${smallest}`;
  }
  if (
    minimum >= 0 &&
    minimum < THREE_TRIPLE_RADIX &&
    clampedMax >= 0 &&
    clampedMax < THREE_TRIPLE_RADIX &&
    (smallest === Infinity ||
      (smallest >= 0 && smallest < THREE_TRIPLE_RADIX - 1))
  ) {
    return (
      (minimum * THREE_TRIPLE_RADIX + clampedMax) * THREE_TRIPLE_RADIX +
      (smallest === Infinity ? THREE_TRIPLE_RADIX - 1 : smallest)
    );
  }
  return `${minimum}:${clampedMax}:${smallest}`;
}

function buildInitialAtLeast(mandatory: readonly PromptContribution[]): {
  initial: AtLeastNode;
  hasAlt: boolean;
} {
  let minimum = 0;
  let maximum = 0;
  let smallest = Infinity;
  let hasAlt = false;
  for (let i = 0; i < mandatory.length; i += 1) {
    const c = mandatory[i]!;
    const alt = c.alternativeContribution;
    const cMin =
      alt === undefined ? c.contribution : Math.min(c.contribution, alt);
    const cMax =
      alt === undefined ? c.contribution : Math.max(c.contribution, alt);
    if (cMin !== cMax) hasAlt = true;
    minimum += cMin;
    maximum += cMax;
    if (cMin < smallest) smallest = cMin;
  }
  return {
    initial: { prev: null, index: -1, count: 0, minimum, maximum, smallest },
    hasAlt,
  };
}

function findAtLeastSelection(
  candidates: readonly PromptContribution[],
  mandatory: readonly PromptContribution[],
  target: number,
  minimumCount: number,
  maximumCount: number,
): readonly number[] | null {
  if (maximumCount < 0 || minimumCount > maximumCount) return null;
  const { initial, hasAlt: mandatoryHasAlt } = buildInitialAtLeast(mandatory);
  if (minimumCount === 0 && isValidAtLeastNode(initial, target)) return [];

  const cappedMax = Math.min(maximumCount, candidates.length);
  if (cappedMax === 0) return null;

  let hasAlt = mandatoryHasAlt;
  let allPositive = true;
  for (let i = 0; i < candidates.length; i += 1) {
    const c = candidates[i]!;
    const alt = c.alternativeContribution;
    const cMin =
      alt === undefined ? c.contribution : Math.min(c.contribution, alt);
    const cMax =
      alt === undefined ? c.contribution : Math.max(c.contribution, alt);
    if (cMin !== cMax) hasAlt = true;
    if (cMin <= 0) allPositive = false;
  }
  const noAlternative = !hasAlt;
  const suffixMax = computeSuffixMax(candidates);

  // Flat insertion-ordered state list + per-count numeric dedup sets preserve
  // exact tie-breaking order while avoiding Map cloning and string keys.
  const states: AtLeastNode[] = [initial];
  const seenByCount: Set<number | string>[] = Array.from(
    { length: cappedMax + 1 },
    () => new Set<number | string>(),
  );
  seenByCount[0]!.add(
    atLeastPackedKey(
      initial.minimum,
      Math.min(initial.maximum, target),
      initial.smallest,
      noAlternative,
    ),
  );

  for (let index = 0; index < candidates.length; index += 1) {
    const c = candidates[index]!;
    const alt = c.alternativeContribution;
    const cMin =
      alt === undefined ? c.contribution : Math.min(c.contribution, alt);
    const cMax =
      alt === undefined ? c.contribution : Math.max(c.contribution, alt);
    const remMax = suffixMax[index + 1]!;
    const remCards = candidates.length - 1 - index;
    const priorLen = states.length;

    for (let s = 0; s < priorLen; s += 1) {
      const state = states[s]!;
      const nextCount = state.count + 1;
      if (nextCount > cappedMax) continue;
      if (nextCount + remCards < minimumCount) continue;
      if (allPositive && state.minimum >= target) continue;

      const nextMin = state.minimum + cMin;
      const nextSmallest = cMin < state.smallest ? cMin : state.smallest;
      if (nextSmallest !== Infinity && nextMin - nextSmallest >= target)
        continue;
      const nextMax = state.maximum + cMax;
      if (nextMax + remMax < target) continue;

      if (
        nextSmallest !== Infinity &&
        nextMax >= target &&
        nextCount >= minimumCount
      ) {
        return reconstructAtLeast({
          prev: state,
          index,
          count: nextCount,
          minimum: nextMin,
          maximum: nextMax,
          smallest: nextSmallest,
        });
      }

      // When all candidate contributions are positive, any state with
      // minimum >= target can never produce a valid descendant.
      if (allPositive && nextMin >= target) continue;

      const key = atLeastPackedKey(
        nextMin,
        nextMax < target ? nextMax : target,
        nextSmallest,
        noAlternative,
      );
      const seen = seenByCount[nextCount]!;
      if (!seen.has(key)) {
        seen.add(key);
        states.push({
          prev: state,
          index,
          count: nextCount,
          minimum: nextMin,
          maximum: nextMax,
          smallest: nextSmallest,
        });
      }
    }
  }
  return null;
}

function findAtLeastSelectionForCounts(
  candidates: readonly PromptContribution[],
  mandatory: readonly PromptContribution[],
  target: number,
  counts: readonly number[],
): readonly number[] | null {
  let minCount = Infinity;
  let maxCount = -1;
  for (let i = 0; i < counts.length; i += 1) {
    const c = counts[i]!;
    if (c >= 0) {
      if (c < minCount) minCount = c;
      if (c > maxCount) maxCount = c;
    }
  }
  if (maxCount < 0) return null;

  const { initial, hasAlt: mandatoryHasAlt } = buildInitialAtLeast(mandatory);
  const cappedMax = Math.min(maxCount, candidates.length);
  const firstValidByCount = new Array<AtLeastNode | undefined>(cappedMax + 1);
  if (isValidAtLeastNode(initial, target)) {
    firstValidByCount[0] = initial;
    if (counts[0] === 0) return [];
  }
  if (cappedMax === 0) return null;

  let hasAlt = mandatoryHasAlt;
  let allPositive = true;
  for (let i = 0; i < candidates.length; i += 1) {
    const c = candidates[i]!;
    const alt = c.alternativeContribution;
    const cMin =
      alt === undefined ? c.contribution : Math.min(c.contribution, alt);
    const cMax =
      alt === undefined ? c.contribution : Math.max(c.contribution, alt);
    if (cMin !== cMax) hasAlt = true;
    if (cMin <= 0) allPositive = false;
  }
  const noAlternative = !hasAlt;
  const suffixMax = computeSuffixMax(candidates);
  const topPriorityCount = counts[0]!;

  const states: AtLeastNode[] = [initial];
  const seenByCount: Set<number | string>[] = Array.from(
    { length: cappedMax + 1 },
    () => new Set<number | string>(),
  );
  seenByCount[0]!.add(
    atLeastPackedKey(
      initial.minimum,
      Math.min(initial.maximum, target),
      initial.smallest,
      noAlternative,
    ),
  );

  for (let index = 0; index < candidates.length; index += 1) {
    const c = candidates[index]!;
    const alt = c.alternativeContribution;
    const cMin =
      alt === undefined ? c.contribution : Math.min(c.contribution, alt);
    const cMax =
      alt === undefined ? c.contribution : Math.max(c.contribution, alt);
    const remMax = suffixMax[index + 1]!;
    const remCards = candidates.length - 1 - index;
    const priorLen = states.length;

    for (let s = 0; s < priorLen; s += 1) {
      const state = states[s]!;
      const nextCount = state.count + 1;
      if (nextCount > cappedMax) continue;
      if (nextCount + remCards < minCount) continue;
      if (allPositive && state.minimum >= target) continue;

      const nextMin = state.minimum + cMin;
      const nextSmallest = cMin < state.smallest ? cMin : state.smallest;
      if (nextSmallest !== Infinity && nextMin - nextSmallest >= target)
        continue;
      const nextMax = state.maximum + cMax;
      if (nextMax + remMax < target) continue;

      if (
        nextSmallest !== Infinity &&
        nextMax >= target &&
        firstValidByCount[nextCount] === undefined
      ) {
        firstValidByCount[nextCount] = {
          prev: state,
          index,
          count: nextCount,
          minimum: nextMin,
          maximum: nextMax,
          smallest: nextSmallest,
        };
        if (nextCount === topPriorityCount)
          return reconstructAtLeast(firstValidByCount[nextCount]!);
      }

      if (allPositive && nextMin >= target) continue;

      const key = atLeastPackedKey(
        nextMin,
        nextMax < target ? nextMax : target,
        nextSmallest,
        noAlternative,
      );
      const seen = seenByCount[nextCount]!;
      if (!seen.has(key)) {
        seen.add(key);
        states.push({
          prev: state,
          index,
          count: nextCount,
          minimum: nextMin,
          maximum: nextMax,
          smallest: nextSmallest,
        });
      }
    }
  }

  for (let i = 0; i < counts.length; i += 1) {
    const count = counts[i]!;
    if (count < 0 || count > cappedMax) continue;
    const found = firstValidByCount[count];
    if (found !== undefined) return reconstructAtLeast(found);
  }
  return null;
}

function isValidAtLeastNode(state: AtLeastNode, target: number): boolean {
  return (
    state.smallest !== Infinity &&
    state.maximum >= target &&
    state.minimum - state.smallest < target
  );
}
