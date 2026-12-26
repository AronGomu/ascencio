import { describe, expect, it } from "vitest";
import { computeDuelLogWindow } from "../../src/battle/app/components/duel-field/duel-log-window.ts";

describe("computeDuelLogWindow", () => {
  it("keeps lists up to the small threshold unvirtualized", () => {
    const win = computeDuelLogWindow({
      totalEntries: 126,
      rowHeight: 28,
      scrollTop: 0,
      viewportHeight: 0,
      overscan: 12,
      smallThreshold: 150,
      unmeasuredTailCap: 60,
      followTail: true,
    });
    expect(win.virtualized).toBe(false);
    expect(win.startIndex).toBe(0);
    expect(win.endIndex).toBe(126);
    expect(win.paddingTop).toBe(0);
    expect(win.paddingBottom).toBe(0);
  });

  it("caps initial unmeasured render to the newest tail entries", () => {
    const win = computeDuelLogWindow({
      totalEntries: 2_000,
      rowHeight: 28,
      scrollTop: 0,
      viewportHeight: 0,
      overscan: 12,
      smallThreshold: 150,
      unmeasuredTailCap: 60,
      followTail: true,
    });
    expect(win.virtualized).toBe(true);
    expect(win.startIndex).toBe(1_940);
    expect(win.endIndex).toBe(2_000);
    expect(win.paddingTop).toBe(1_940 * 28);
    expect(win.paddingBottom).toBe(0);
  });

  it("pins directly to the tail while following new entries", () => {
    const win = computeDuelLogWindow({
      totalEntries: 2_000,
      rowHeight: 28,
      scrollTop: 0,
      viewportHeight: 320,
      overscan: 12,
      smallThreshold: 150,
      unmeasuredTailCap: 60,
      followTail: true,
    });
    expect(win.virtualized).toBe(true);
    expect(win.endIndex).toBe(2_000);
    expect(win.endIndex - win.startIndex).toBe(36);
    expect(win.paddingBottom).toBe(0);
  });

  it("windows around scrollTop when user scrolls up into history", () => {
    const top = computeDuelLogWindow({
      totalEntries: 2_000,
      rowHeight: 28,
      scrollTop: 0,
      viewportHeight: 320,
      overscan: 12,
      smallThreshold: 150,
      unmeasuredTailCap: 60,
      followTail: false,
    });
    expect(top.startIndex).toBe(0);
    expect(top.endIndex).toBe(24);
    expect(top.paddingTop).toBe(0);
    expect(top.paddingBottom).toBe((2_000 - 24) * 28);

    const mid = computeDuelLogWindow({
      totalEntries: 2_000,
      rowHeight: 28,
      scrollTop: 1_000 * 28,
      viewportHeight: 320,
      overscan: 12,
      smallThreshold: 150,
      unmeasuredTailCap: 60,
      followTail: false,
    });
    expect(mid.startIndex).toBe(988);
    expect(mid.endIndex).toBe(1_024);
    expect(mid.paddingTop).toBe(988 * 28);
    expect(mid.paddingBottom).toBe((2_000 - 1_024) * 28);
  });
});
