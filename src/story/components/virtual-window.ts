/** Pure viewport windowing math for large Story lists and grids.
 *
 *  Kept DOM-free aside from tiny computed-style readers so window boundaries
 *  can be unit-tested directly without mounting a browser. */

export interface VirtualListInput {
  readonly totalItems: number;
  readonly itemHeight: number;
  readonly itemGap: number;
  readonly scrollTop: number;
  readonly viewportHeight: number;
  readonly overscan: number;
  readonly smallThreshold: number;
  readonly unmeasuredCap?: number;
}

export interface VirtualGridInput {
  readonly totalItems: number;
  readonly columns: number;
  readonly rowHeight: number;
  readonly rowGap: number;
  readonly scrollTop: number;
  readonly viewportHeight: number;
  readonly overscanRows: number;
  readonly smallThreshold: number;
  readonly unmeasuredCap?: number;
}

export interface VirtualWindow {
  readonly virtualized: boolean;
  readonly startIndex: number;
  readonly endIndex: number;
  readonly paddingTop: number;
  readonly paddingBottom: number;
  readonly totalHeight: number;
}

export interface SectionedGridSection<T> {
  readonly key: string;
  readonly hasHeading: boolean;
  readonly items: readonly T[];
}

export interface SectionedGridInput<T> {
  readonly sections: readonly SectionedGridSection<T>[];
  readonly columns: number;
  readonly rowHeight: number;
  readonly rowGap: number;
  readonly headingHeight: number;
  readonly headingGap: number;
  readonly sectionGap: number;
  readonly scrollTop: number;
  readonly viewportHeight: number;
  readonly overscanRows: number;
  readonly smallThreshold: number;
  readonly unmeasuredCap?: number;
  readonly includeUnmeasuredPadding?: boolean;
}

export interface VisibleGridSection<T> {
  readonly key: string;
  readonly sectionIndex: number;
  readonly showHeading: boolean;
  readonly startIndex: number;
  readonly endIndex: number;
  readonly items: readonly T[];
}

export interface SectionedGridWindow<T> {
  readonly virtualized: boolean;
  readonly sections: readonly VisibleGridSection<T>[];
  readonly renderedCount: number;
  readonly totalCount: number;
  readonly paddingTop: number;
  readonly paddingBottom: number;
  readonly totalHeight: number;
}

export function computeListWindow(input: VirtualListInput): VirtualWindow {
  const { totalItems, smallThreshold } = input;
  if (totalItems <= 0) {
    return {
      virtualized: false,
      startIndex: 0,
      endIndex: 0,
      paddingTop: 0,
      paddingBottom: 0,
      totalHeight: 0,
    };
  }
  const itemHeight = Math.max(1, input.itemHeight);
  const itemGap = Math.max(0, input.itemGap);
  const stride = itemHeight + itemGap;
  const totalHeight = totalItems * itemHeight + (totalItems - 1) * itemGap;

  if (totalItems <= smallThreshold) {
    return {
      virtualized: false,
      startIndex: 0,
      endIndex: totalItems,
      paddingTop: 0,
      paddingBottom: 0,
      totalHeight,
    };
  }

  if (input.viewportHeight <= 0) {
    const endIndex = Math.min(
      totalItems,
      Math.max(1, input.unmeasuredCap ?? smallThreshold),
    );
    const renderedBottom = endIndex * itemHeight + (endIndex - 1) * itemGap;
    return {
      virtualized: true,
      startIndex: 0,
      endIndex,
      paddingTop: 0,
      paddingBottom: Math.max(0, totalHeight - renderedBottom),
      totalHeight,
    };
  }

  const overscan = Math.max(0, input.overscan);
  const maxScroll = Math.max(0, totalHeight - input.viewportHeight);
  const clampedScroll = Math.max(0, Math.min(input.scrollTop, maxScroll));
  const rawStart = Math.floor(clampedScroll / stride);
  const rawEnd = Math.ceil((clampedScroll + input.viewportHeight) / stride);
  const startIndex = Math.max(0, rawStart - overscan);
  const endIndex = Math.min(
    totalItems,
    Math.max(startIndex + 1, rawEnd + overscan),
  );
  const paddingTop = startIndex * stride;
  const renderedBottom = endIndex * itemHeight + (endIndex - 1) * itemGap;
  return {
    virtualized: true,
    startIndex,
    endIndex,
    paddingTop,
    paddingBottom: Math.max(0, totalHeight - renderedBottom),
    totalHeight,
  };
}

export function computeGridWindow(input: VirtualGridInput): VirtualWindow {
  const { totalItems, smallThreshold } = input;
  if (totalItems <= 0) {
    return {
      virtualized: false,
      startIndex: 0,
      endIndex: 0,
      paddingTop: 0,
      paddingBottom: 0,
      totalHeight: 0,
    };
  }
  const cols = Math.max(1, Math.floor(input.columns));
  const rowHeight = Math.max(1, input.rowHeight);
  const rowGap = Math.max(0, input.rowGap);
  const rowStride = rowHeight + rowGap;
  const totalRows = Math.ceil(totalItems / cols);
  const totalHeight = totalRows * rowHeight + (totalRows - 1) * rowGap;

  if (totalItems <= smallThreshold) {
    return {
      virtualized: false,
      startIndex: 0,
      endIndex: totalItems,
      paddingTop: 0,
      paddingBottom: 0,
      totalHeight,
    };
  }

  if (input.viewportHeight <= 0) {
    const cap = Math.max(cols, input.unmeasuredCap ?? smallThreshold);
    const capRows = Math.min(totalRows, Math.ceil(cap / cols));
    const endIndex = Math.min(totalItems, capRows * cols);
    const renderedBottom =
      capRows * rowHeight + Math.max(0, capRows - 1) * rowGap;
    return {
      virtualized: true,
      startIndex: 0,
      endIndex,
      paddingTop: 0,
      paddingBottom: Math.max(0, totalHeight - renderedBottom),
      totalHeight,
    };
  }

  const overscanRows = Math.max(0, input.overscanRows);
  const maxScroll = Math.max(0, totalHeight - input.viewportHeight);
  const clampedScroll = Math.max(0, Math.min(input.scrollTop, maxScroll));
  const startRow = Math.max(
    0,
    Math.floor(clampedScroll / rowStride) - overscanRows,
  );
  const endRow = Math.min(
    totalRows,
    Math.max(
      startRow + 1,
      Math.ceil((clampedScroll + input.viewportHeight) / rowStride) +
        overscanRows,
    ),
  );
  const startIndex = Math.min(totalItems, startRow * cols);
  const endIndex = Math.min(totalItems, endRow * cols);
  const paddingTop = startRow * rowStride;
  const renderedBottom = endRow * rowHeight + Math.max(0, endRow - 1) * rowGap;
  return {
    virtualized: true,
    startIndex,
    endIndex,
    paddingTop,
    paddingBottom: Math.max(0, totalHeight - renderedBottom),
    totalHeight,
  };
}

export function computeSectionedGridWindow<T>(
  input: SectionedGridInput<T>,
): SectionedGridWindow<T> {
  let totalCount = 0;
  for (const section of input.sections) totalCount += section.items.length;

  if (totalCount === 0) {
    return {
      virtualized: false,
      sections: [],
      renderedCount: 0,
      totalCount: 0,
      paddingTop: 0,
      paddingBottom: 0,
      totalHeight: 0,
    };
  }

  const cols = Math.max(1, Math.floor(input.columns));
  const rowHeight = Math.max(1, input.rowHeight);
  const rowGap = Math.max(0, input.rowGap);
  const rowStride = rowHeight + rowGap;
  const headingHeight = Math.max(0, input.headingHeight);
  const headingGap = Math.max(0, input.headingGap);
  const sectionGap = Math.max(0, input.sectionGap);

  if (totalCount <= input.smallThreshold) {
    const all: VisibleGridSection<T>[] = [];
    for (let i = 0; i < input.sections.length; i += 1) {
      const section = input.sections[i]!;
      if (section.items.length === 0) continue;
      all.push({
        key: section.key,
        sectionIndex: i,
        showHeading: section.hasHeading,
        startIndex: 0,
        endIndex: section.items.length,
        items: section.items,
      });
    }
    return {
      virtualized: false,
      sections: all,
      renderedCount: totalCount,
      totalCount,
      paddingTop: 0,
      paddingBottom: 0,
      totalHeight: 0,
    };
  }

  interface SectionMetric {
    readonly sectionIndex: number;
    readonly section: SectionedGridSection<T>;
    readonly rowCount: number;
    readonly yStart: number;
    readonly cardsTop: number;
    readonly cardsBottom: number;
    readonly yEnd: number;
  }

  const nonEmptyIndices: number[] = [];
  for (let i = 0; i < input.sections.length; i += 1) {
    if (input.sections[i]!.items.length > 0) nonEmptyIndices.push(i);
  }

  const metrics: SectionMetric[] = [];
  let cursor = 0;
  for (let pos = 0; pos < nonEmptyIndices.length; pos += 1) {
    const sectionIndex = nonEmptyIndices[pos]!;
    const section = input.sections[sectionIndex]!;
    const rowCount = Math.ceil(section.items.length / cols);
    const yStart = cursor;
    const headerSpan = section.hasHeading ? headingHeight + headingGap : 0;
    const cardsTop = yStart + headerSpan;
    const gridHeight =
      rowCount * rowHeight + Math.max(0, rowCount - 1) * rowGap;
    const cardsBottom = cardsTop + gridHeight;
    const isLast = pos === nonEmptyIndices.length - 1;
    const yEnd = cardsBottom + (isLast ? 0 : sectionGap);
    metrics.push({
      sectionIndex,
      section,
      rowCount,
      yStart,
      cardsTop,
      cardsBottom,
      yEnd,
    });
    cursor = yEnd;
  }
  const totalHeight = cursor;

  if (input.viewportHeight <= 0) {
    const cap = Math.max(1, input.unmeasuredCap ?? input.smallThreshold);
    const visible: VisibleGridSection<T>[] = [];
    let remaining = cap;
    let renderedCount = 0;
    let renderedBottom = 0;
    for (const metric of metrics) {
      if (remaining <= 0) break;
      const take = Math.min(metric.section.items.length, remaining);
      const items =
        take === metric.section.items.length
          ? metric.section.items
          : metric.section.items.slice(0, take);
      visible.push({
        key: metric.section.key,
        sectionIndex: metric.sectionIndex,
        showHeading: metric.section.hasHeading,
        startIndex: 0,
        endIndex: take,
        items,
      });
      remaining -= take;
      renderedCount += take;
      if (take === metric.section.items.length) {
        renderedBottom = metric.yEnd;
      } else {
        const takenRows = Math.ceil(take / cols);
        renderedBottom =
          metric.cardsTop +
          takenRows * rowHeight +
          Math.max(0, takenRows - 1) * rowGap;
      }
    }
    const includePad = input.includeUnmeasuredPadding ?? true;
    return {
      virtualized: true,
      sections: visible,
      renderedCount,
      totalCount,
      paddingTop: 0,
      paddingBottom: includePad ? Math.max(0, totalHeight - renderedBottom) : 0,
      totalHeight,
    };
  }

  const overscanPx = Math.max(0, input.overscanRows) * rowStride;
  const maxScroll = Math.max(0, totalHeight - input.viewportHeight);
  const clampedScroll = Math.max(0, Math.min(input.scrollTop, maxScroll));
  const viewTop = Math.max(0, clampedScroll - overscanPx);
  const viewBottom = Math.min(
    totalHeight,
    clampedScroll + input.viewportHeight + overscanPx,
  );

  const visible: VisibleGridSection<T>[] = [];
  let renderedCount = 0;
  let renderedTop = 0;
  let renderedBottom = 0;
  let hasFirst = false;

  for (const metric of metrics) {
    if (metric.yEnd <= viewTop || metric.yStart >= viewBottom) continue;
    const showHeading =
      metric.section.hasHeading &&
      metric.cardsTop > viewTop &&
      metric.yStart < viewBottom;
    const relTop = Math.max(0, viewTop - metric.cardsTop);
    const relBottom = Math.max(0, viewBottom - metric.cardsTop);
    const startRow = Math.min(metric.rowCount, Math.floor(relTop / rowStride));
    let endRow = Math.min(metric.rowCount, Math.ceil(relBottom / rowStride));
    if (showHeading && endRow === 0 && metric.rowCount > 0) endRow = 1;
    if (!showHeading && startRow >= endRow) continue;

    const startIndex = Math.min(metric.section.items.length, startRow * cols);
    const endIndex = Math.min(metric.section.items.length, endRow * cols);
    const items =
      startIndex === 0 && endIndex === metric.section.items.length
        ? metric.section.items
        : metric.section.items.slice(startIndex, endIndex);

    if (!hasFirst) {
      renderedTop = showHeading
        ? metric.yStart
        : metric.cardsTop + startRow * rowStride;
      hasFirst = true;
    }

    renderedBottom =
      endRow >= metric.rowCount
        ? metric.yEnd
        : metric.cardsTop +
          endRow * rowHeight +
          Math.max(0, endRow - 1) * rowGap;

    visible.push({
      key: metric.section.key,
      sectionIndex: metric.sectionIndex,
      showHeading,
      startIndex,
      endIndex,
      items,
    });
    renderedCount += items.length;
  }

  if (visible.length === 0 && metrics.length > 0) {
    const last = metrics[metrics.length - 1]!;
    const startRow = Math.max(0, last.rowCount - 1);
    const startIndex = startRow * cols;
    const items = last.section.items.slice(startIndex);
    visible.push({
      key: last.section.key,
      sectionIndex: last.sectionIndex,
      showHeading: startRow === 0 && last.section.hasHeading,
      startIndex,
      endIndex: last.section.items.length,
      items,
    });
    renderedCount = items.length;
    renderedTop =
      startRow === 0 && last.section.hasHeading
        ? last.yStart
        : last.cardsTop + startRow * rowStride;
    renderedBottom = last.yEnd;
  }

  return {
    virtualized: true,
    sections: visible,
    renderedCount,
    totalCount,
    paddingTop: Math.max(0, renderedTop),
    paddingBottom: Math.max(0, totalHeight - renderedBottom),
    totalHeight,
  };
}

const RESOLVED_PX_TRACK = /^\d+(?:\.\d+)?px$/;

/** Read the resolved CSS Grid column count in real browsers; falls back safely in JSDOM. */
export function measureGridColumns(
  grid: HTMLElement | null,
  fallbackColumns: number,
): number {
  const safeFallback = Math.max(1, Math.floor(fallbackColumns));
  if (grid === null || typeof getComputedStyle !== "function")
    return safeFallback;
  const template = getComputedStyle(grid).gridTemplateColumns;
  if (!template || template === "none") return safeFallback;
  const tracks = template.trim().split(/\s+/);
  if (tracks.length === 0) return safeFallback;
  for (const track of tracks) {
    if (!RESOLVED_PX_TRACK.test(track)) return safeFallback;
  }
  return tracks.length;
}

/** Read computed `rowGap` in pixels; falls back when layout CSS is absent. */
export function measureRowGap(
  element: HTMLElement | null,
  fallbackGap: number,
): number {
  if (element === null || typeof getComputedStyle !== "function")
    return fallbackGap;
  const parsed = Number.parseFloat(getComputedStyle(element).rowGap);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallbackGap;
}
