/** Pure tail-aware viewport windowing math for `DuelLog.svelte`. */

export interface DuelLogWindowInput {
  readonly totalEntries: number;
  readonly rowHeight: number;
  readonly scrollTop: number;
  readonly viewportHeight: number;
  readonly overscan: number;
  readonly smallThreshold: number;
  readonly unmeasuredTailCap: number;
  readonly followTail: boolean;
}

export interface DuelLogWindow {
  readonly virtualized: boolean;
  readonly startIndex: number;
  readonly endIndex: number;
  readonly paddingTop: number;
  readonly paddingBottom: number;
  readonly totalHeight: number;
}

export function computeDuelLogWindow(input: DuelLogWindowInput): DuelLogWindow {
  const { totalEntries, smallThreshold } = input;
  const safeRowHeight = Math.max(1, input.rowHeight);
  const totalHeight = totalEntries * safeRowHeight;

  if (totalEntries <= 0) {
    return {
      virtualized: false,
      startIndex: 0,
      endIndex: 0,
      paddingTop: 0,
      paddingBottom: 0,
      totalHeight: 0,
    };
  }

  if (totalEntries <= smallThreshold) {
    return {
      virtualized: false,
      startIndex: 0,
      endIndex: totalEntries,
      paddingTop: 0,
      paddingBottom: 0,
      totalHeight,
    };
  }

  if (input.viewportHeight <= 0) {
    const cap = Math.max(1, input.unmeasuredTailCap);
    const startIndex = Math.max(0, totalEntries - cap);
    return {
      virtualized: true,
      startIndex,
      endIndex: totalEntries,
      paddingTop: startIndex * safeRowHeight,
      paddingBottom: 0,
      totalHeight,
    };
  }

  const overscan = Math.max(0, input.overscan);
  if (input.followTail) {
    const windowSize =
      Math.ceil(input.viewportHeight / safeRowHeight) + overscan * 2;
    const startIndex = Math.max(0, totalEntries - windowSize);
    return {
      virtualized: true,
      startIndex,
      endIndex: totalEntries,
      paddingTop: startIndex * safeRowHeight,
      paddingBottom: 0,
      totalHeight,
    };
  }

  const maxScroll = Math.max(0, totalHeight - input.viewportHeight);
  const clampedScroll = Math.max(0, Math.min(input.scrollTop, maxScroll));
  const rawStart = Math.floor(clampedScroll / safeRowHeight);
  const rawEnd = Math.ceil(
    (clampedScroll + input.viewportHeight) / safeRowHeight,
  );
  const startIndex = Math.max(0, rawStart - overscan);
  const endIndex = Math.min(
    totalEntries,
    Math.max(startIndex + 1, rawEnd + overscan),
  );
  return {
    virtualized: true,
    startIndex,
    endIndex,
    paddingTop: startIndex * safeRowHeight,
    paddingBottom: Math.max(0, (totalEntries - endIndex) * safeRowHeight),
    totalHeight,
  };
}
