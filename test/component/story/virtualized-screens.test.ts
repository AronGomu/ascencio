// @vitest-environment jsdom
import { cleanup, fireEvent, render } from "@testing-library/svelte";
import { userEvent } from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import DuelLog from "../../../src/battle/app/components/duel-field/DuelLog.svelte";
import type { DuelLogEntry } from "../../../src/battle/app/stores/duel-store.ts";
import type { ShopRarity } from "../../../src/story/model/story-state.ts";
import HistoryOverlay from "../../../src/story/overlays/HistoryOverlay.svelte";
import ShopBrowseScreen from "../../../src/story/shop/ShopBrowseScreen.svelte";
import ShopCardListScreen from "../../../src/story/shop/ShopCardListScreen.svelte";
import ShopSellScreen from "../../../src/story/shop/ShopSellScreen.svelte";
import type { ShopSetEntry } from "../../../src/story/shop/data/shop-set-data.ts";

afterEach(() => cleanup());

const noop = () => undefined;

describe("virtualized heavy screens", () => {
  it("ShopSellScreen bounds large grids and tracks incremental totals accurately", async () => {
    const cards = Array.from({ length: 200 }, (_, i) => ({
      code: 1000 + i,
      name: `Sell Card ${i}`,
      imageUrl: null,
      rarity: (i % 2 === 0 ? "common" : "rare") as ShopRarity,
      owned: 3,
    }));
    const onsell = vi.fn();
    const { container } = render(ShopSellScreen, {
      cards,
      onsell,
      onback: noop,
    });

    const initialTiles = container.querySelectorAll(
      '[data-cy^="story-shop-sell-card-"]',
    );
    expect(initialTiles.length).toBeGreaterThan(0);
    expect(initialTiles.length).toBeLessThanOrEqual(60);

    const user = userEvent.setup();
    await user.click(
      container.querySelector('[data-cy="story-shop-sell-plus-1000"]')!,
    );
    await user.click(
      container.querySelector('[data-cy="story-shop-sell-plus-1001"]')!,
    );
    expect(
      container.querySelector('[data-cy="story-shop-sell-selected-1000"]')
        ?.textContent,
    ).toBe("1");
    expect(
      container.querySelector('[data-cy="story-shop-sell-selected-1001"]')
        ?.textContent,
    ).toBe("1");
    expect(
      container.querySelector('[data-cy="story-shop-sell-total"]')?.textContent,
    ).toBe("Total: 3 DP");

    await user.click(
      container.querySelector('[data-cy="story-shop-sell-minus-1000"]')!,
    );
    expect(
      container.querySelector('[data-cy="story-shop-sell-total"]')?.textContent,
    ).toBe("Total: 2 DP");

    await user.click(
      container.querySelector('[data-cy="story-shop-sell-confirm"]')!,
    );
    expect(onsell).toHaveBeenCalledWith([
      { code: 1001, quantity: 1, rarity: "rare" },
    ]);
    expect(
      container.querySelector('[data-cy="story-shop-sell-total"]')?.textContent,
    ).toBe("Total: 0 DP");
  });

  it("HistoryOverlay bounds 300 entries and preserves real entry indices", () => {
    const entries = Array.from({ length: 300 }, (_, i) => ({
      speaker: i % 2 === 0 ? "Rin" : null,
      text: `Line ${i}`,
    }));
    const { container } = render(HistoryOverlay, { entries });

    const rendered = container.querySelectorAll(
      '[data-cy^="story-history-entry-"]',
    );
    expect(rendered.length).toBeGreaterThan(0);
    expect(rendered.length).toBeLessThanOrEqual(60);
    expect(
      container.querySelector('[data-cy="story-history-entry-0"]')?.textContent,
    ).toContain("Line 0");
    expect(
      container.querySelector('[data-cy="story-history-entry-299"]'),
    ).toBeNull();
  });

  it("ShopBrowseScreen bounds 200 sets while keeping the latest row", () => {
    const sets: readonly ShopSetEntry[] = Array.from(
      { length: 200 },
      (_, i) => ({
        id: `set-${i}`,
        name: `Booster Set ${i}`,
        releaseYear: 2000 + (i % 25),
        released: true,
        cards: [],
      }),
    );
    const { container } = render(ShopBrowseScreen, {
      sets,
      dp: 1000,
      onbuy: noop,
      onback: noop,
    });

    const rendered = container.querySelectorAll(
      'button[data-cy^="story-shop-set-"]',
    );
    expect(rendered.length).toBeGreaterThan(0);
    expect(rendered.length).toBeLessThanOrEqual(40);
    expect(
      container.querySelectorAll('button[data-cy^="story-shop-latest-"]')
        .length,
    ).toBe(4);
  });

  it("ShopCardListScreen bounds 200 cards across ungrouped and rarity-grouped views", async () => {
    const rarities: readonly ShopRarity[] = [
      "common",
      "rare",
      "super-rare",
      "ultra-rare",
    ];
    const cards = Array.from({ length: 200 }, (_, i) => ({
      key: `card-${i}`,
      code: 2000 + i,
      name: `Card ${String(i).padStart(3, "0")}`,
      description: `Effect text ${i}`,
      imageUrl: null,
      rarity: rarities[i % rarities.length]!,
      priceDp: 100,
    }));
    const { container } = render(ShopCardListScreen, {
      setName: "Huge Set",
      dp: 500,
      cards,
      onbuysingle: noop,
      onback: noop,
    });

    expect(
      container.querySelectorAll('[data-cy^="story-shop-card-buy-"]').length,
    ).toBeLessThanOrEqual(48);

    await fireEvent.mouseEnter(
      container.querySelector('[data-cy="story-shop-card-card-5"]')!,
    );
    expect(
      container.querySelector('[data-cy="story-shop-card-preview-name"]')
        ?.textContent,
    ).toBe("Card 005");

    const user = userEvent.setup();
    const sortBtn = container.querySelector(
      '[data-cy="story-shop-cards-rarity-sort"]',
    ) as HTMLButtonElement;
    await user.click(sortBtn);
    expect(
      container.querySelector('[data-cy="story-shop-cards-group-common"]'),
    ).not.toBeNull();
    expect(
      container.querySelectorAll('[data-cy^="story-shop-card-buy-"]').length,
    ).toBeLessThanOrEqual(48);

    await user.click(sortBtn);
    expect(
      container.querySelector('[data-cy="story-shop-cards-group-ultra-rare"]'),
    ).not.toBeNull();
  });

  it("DuelLog bounds 500 entries to the tail and switches to top on scroll", async () => {
    const entries: DuelLogEntry[] = [
      {
        kind: "truncated",
        logSequence: 0,
        omittedCount: 100,
        text: "100 earlier duel events omitted.",
      },
      ...Array.from({ length: 499 }, (_, i): DuelLogEntry => ({
        kind: "activity",
        logSequence: i + 101,
        sourceType: "phaseChanged",
        text: `Event ${i + 101}`,
      })),
    ];

    const { container } = render(DuelLog, { entries });
    expect(
      container.querySelector('[data-cy="duel-log-count"]')?.textContent,
    ).toBe("500/2,000");
    const initialRows = container.querySelectorAll(
      '[data-cy^="duel-log-entry-"]',
    );
    expect(initialRows.length).toBeLessThanOrEqual(70);
    expect(
      container.querySelector('[data-cy="duel-log-entry-599"]'),
    ).not.toBeNull();
    expect(
      container
        .querySelector('[data-cy="duel-log-latest-announcement"]')
        ?.textContent?.trim(),
    ).toBe("Event 599");

    const scroller = container.querySelector(
      '[data-cy="duel-log-scroll"]',
    ) as HTMLDivElement;
    Object.defineProperty(scroller, "clientHeight", {
      value: 320,
      configurable: true,
    });
    Object.defineProperty(scroller, "scrollHeight", {
      value: 500 * 28,
      configurable: true,
    });
    scroller.scrollTop = 0;
    await fireEvent.scroll(scroller);

    // Wait for reactive window update after scrolling away from tail
    expect(
      container.querySelector('[data-cy="duel-log-entry-0"]')?.textContent,
    ).toContain("100 earlier duel events omitted.");
  });
});
