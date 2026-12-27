import { describe, expect, it } from "vitest";
import {
  computeGridWindow,
  computeListWindow,
  computeSectionedGridWindow,
  measureGridColumns,
  measureRowGap,
  type SectionedGridSection,
} from "../../../src/story/components/virtual-window.ts";

describe("computeListWindow", () => {
  it("returns full range without padding for small lists", () => {
    expect(
      computeListWindow({
        totalItems: 40,
        itemHeight: 60,
        itemGap: 12,
        scrollTop: 500,
        viewportHeight: 400,
        overscan: 4,
        smallThreshold: 100,
      }),
    ).toEqual({
      virtualized: false,
      startIndex: 0,
      endIndex: 40,
      paddingTop: 0,
      paddingBottom: 0,
      totalHeight: 40 * 60 + 39 * 12,
    });
  });

  it("caps initial render when viewport is unmeasured", () => {
    const win = computeListWindow({
      totalItems: 5_000,
      itemHeight: 68,
      itemGap: 12,
      scrollTop: 0,
      viewportHeight: 0,
      overscan: 8,
      smallThreshold: 100,
      unmeasuredCap: 50,
    });
    expect(win.virtualized).toBe(true);
    expect(win.startIndex).toBe(0);
    expect(win.endIndex).toBe(50);
    expect(win.paddingTop).toBe(0);
    expect(win.paddingBottom).toBeGreaterThan(0);
  });

  it("tracks real indices across top, middle, and bottom scroll positions", () => {
    const base = {
      totalItems: 5_000,
      itemHeight: 68,
      itemGap: 12,
      viewportHeight: 560,
      overscan: 8,
      smallThreshold: 100,
    };
    const top = computeListWindow({ ...base, scrollTop: 0 });
    expect(top.startIndex).toBe(0);
    expect(top.endIndex).toBeLessThan(30);
    expect(top.paddingTop).toBe(0);

    const mid = computeListWindow({ ...base, scrollTop: 2_500 * 80 });
    expect(mid.startIndex).toBe(2_492);
    expect(mid.endIndex).toBe(2_515);
    expect(mid.paddingTop).toBe(2_492 * 80);

    const bottom = computeListWindow({ ...base, scrollTop: 999_999 });
    expect(bottom.endIndex).toBe(5_000);
    expect(bottom.paddingBottom).toBe(0);
  });
});

describe("computeGridWindow", () => {
  it("renders all items when at or below threshold", () => {
    const win = computeGridWindow({
      totalItems: 60,
      columns: 6,
      rowHeight: 300,
      rowGap: 16,
      scrollTop: 0,
      viewportHeight: 600,
      overscanRows: 2,
      smallThreshold: 60,
    });
    expect(win.virtualized).toBe(false);
    expect(win.startIndex).toBe(0);
    expect(win.endIndex).toBe(60);
    expect(win.paddingTop).toBe(0);
    expect(win.paddingBottom).toBe(0);
  });

  it("aligns slices to whole rows and reaches final partial row cleanly", () => {
    const base = {
      totalItems: 14_794,
      columns: 6,
      rowHeight: 300,
      rowGap: 16,
      viewportHeight: 632,
      overscanRows: 2,
      smallThreshold: 60,
    };
    const top = computeGridWindow({ ...base, scrollTop: 0 });
    expect(top.virtualized).toBe(true);
    expect(top.startIndex).toBe(0);
    expect(top.endIndex).toBe(24);

    const mid = computeGridWindow({ ...base, scrollTop: 1_000 * 316 });
    expect(mid.startIndex % 6).toBe(0);
    expect(mid.endIndex - mid.startIndex).toBeLessThanOrEqual(42);
    expect(mid.paddingTop).toBeGreaterThan(0);
    expect(mid.paddingBottom).toBeGreaterThan(0);

    const bottom = computeGridWindow({ ...base, scrollTop: 10_000_000 });
    expect(bottom.endIndex).toBe(14_794);
    expect(bottom.paddingBottom).toBe(0);
  });
});

describe("computeSectionedGridWindow", () => {
  const sections: readonly SectionedGridSection<number>[] = [
    {
      key: "common",
      hasHeading: true,
      items: Array.from({ length: 120 }, (_, i) => i + 1),
    },
    {
      key: "rare",
      hasHeading: true,
      items: Array.from({ length: 80 }, (_, i) => i + 1_001),
    },
    {
      key: "ultra-rare",
      hasHeading: true,
      items: Array.from({ length: 50 }, (_, i) => i + 2_001),
    },
  ];

  it("respects unmeasured cap across multiple sections for fallback environments", () => {
    const win = computeSectionedGridWindow({
      sections,
      columns: 5,
      rowHeight: 200,
      rowGap: 12,
      headingHeight: 28,
      headingGap: 10,
      sectionGap: 20,
      scrollTop: 0,
      viewportHeight: 0,
      overscanRows: 2,
      smallThreshold: 60,
      unmeasuredCap: 200,
      includeUnmeasuredPadding: false,
    });
    expect(win.virtualized).toBe(true);
    expect(win.renderedCount).toBe(200);
    expect(win.totalCount).toBe(250);
    expect(win.paddingTop).toBe(0);
    expect(win.paddingBottom).toBe(0);
    expect(win.sections.map((s) => [s.key, s.items.length])).toEqual([
      ["common", 120],
      ["rare", 80],
    ]);
  });

  it("windows across section boundaries and unmounts off-screen sections", () => {
    const base = {
      sections,
      columns: 5,
      rowHeight: 200,
      rowGap: 12,
      headingHeight: 28,
      headingGap: 10,
      sectionGap: 20,
      viewportHeight: 600,
      overscanRows: 2,
      smallThreshold: 60,
    };

    const top = computeSectionedGridWindow({ ...base, scrollTop: 0 });
    expect(top.sections.map((s) => s.key)).toEqual(["common"]);
    expect(top.sections[0]!.showHeading).toBe(true);
    expect(top.renderedCount).toBeLessThanOrEqual(40);

    // Scroll into the boundary between common (24 rows) and rare (16 rows).
    const commonHeight = 28 + 10 + 24 * 200 + 23 * 12 + 20;
    const boundary = computeSectionedGridWindow({
      ...base,
      scrollTop: commonHeight - 250,
    });
    expect(boundary.sections.map((s) => s.key)).toEqual(["common", "rare"]);
    expect(boundary.sections[0]!.showHeading).toBe(false);
    expect(boundary.sections[1]!.showHeading).toBe(true);
    expect(boundary.sections[1]!.startIndex).toBe(0);

    // Scroll to the very bottom — only ultra-rare tail remains mounted.
    const bottom = computeSectionedGridWindow({ ...base, scrollTop: 999_999 });
    expect(bottom.sections.at(-1)!.key).toBe("ultra-rare");
    expect(bottom.sections.at(-1)!.items.at(-1)).toBe(2_050);
    expect(bottom.paddingBottom).toBe(0);
    expect(bottom.renderedCount).toBeLessThanOrEqual(45);
  });
});

describe("DOM style fallback readers", () => {
  it("falls back safely when elements are null", () => {
    expect(measureGridColumns(null, 4)).toBe(4);
    expect(measureRowGap(null, 12)).toBe(12);
  });
});
