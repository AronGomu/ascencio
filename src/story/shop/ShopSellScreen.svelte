<script lang="ts">
  import { tick } from "svelte";
  import { SvelteMap } from "svelte/reactivity";
  import StoryCardTile from "../components/StoryCardTile.svelte";
  import {
    computeGridWindow,
    measureGridColumns,
    measureRowGap,
  } from "../components/virtual-window.ts";
  import type { ShopRarity, StoryState } from "../model/story-state.ts";
  import { SELL_PRICE_DP } from "./data/shop-pricing.ts";
  import SellImpactDialog from "./SellImpactDialog.svelte";
  import { decksBrokenBySale, type SaleDeckImpact } from "./sell-impact.ts";

  type SellItem = {
    readonly code: number;
    readonly quantity: number;
    readonly rarity: ShopRarity;
  };

  type SellableCard = {
    readonly code: number;
    readonly name: string;
    readonly imageUrl: string | null;
    readonly rarity: ShopRarity;
    readonly owned: number;
  };

  interface Props {
    sellPrices?: Readonly<Record<ShopRarity, number>>;
    cards?: readonly SellableCard[] | null;
    error?: string | null;
    state?: StoryState | null;
    onsell?: (items: readonly SellItem[]) => void;
    onretry?: () => void;
    onback?: () => void;
  }

  const SMALL_THRESHOLD = 60;
  const UNMEASURED_CAP = 48;
  const OVERSCAN_ROWS = 2;

  /* `null` means the shop data has not loaded, not that the player owns
     nothing: a card's price follows its rarity, and rarity is only knowable
     from that data. Selling is irreversible, so the screen offers no rows at
     all until it can price them. */
  let {
    sellPrices = SELL_PRICE_DP,
    cards = null,
    error = null,
    state: storyState = null,
    onsell = () => undefined,
    onretry = () => undefined,
    onback = () => undefined,
  }: Props = $props();

  const selected = new SvelteMap<number, number>();
  let total = $state(0);
  /* The receipt the dialog is asking about, held rather than recomputed: the
     sale that commits must be the one the player was shown. */
  let pending = $state<readonly SellItem[] | null>(null);
  let impact = $state<readonly SaleDeckImpact[]>([]);
  let sellButton = $state<HTMLButtonElement | undefined>(undefined);

  let gridScroller: HTMLDivElement | null = null;
  let gridTrack = $state<HTMLDivElement | null>(null);
  let scrollTop = $state(0);
  let viewportHeight = $state(0);
  let columns = $state(6);
  let rowHeight = $state(310);
  let rowGap = $state(16);

  let lastCards: readonly SellableCard[] | null = null;
  let lastSellPrices: Readonly<Record<ShopRarity, number>> | null = null;

  $effect(() => {
    const nextCards = cards;
    const nextPrices = sellPrices;
    if (nextCards === lastCards && nextPrices === lastSellPrices) return;
    lastCards = nextCards;
    lastSellPrices = nextPrices;
    if (selected.size === 0) return;
    let recomputed = 0;
    for (const card of nextCards ?? []) {
      const qty = selected.get(card.code) ?? 0;
      if (qty > 0) {
        const clamped = Math.min(qty, card.owned);
        if (clamped !== qty) {
          if (clamped <= 0) selected.delete(card.code);
          else selected.set(card.code, clamped);
        }
        recomputed += clamped * nextPrices[card.rarity];
      }
    }
    total = recomputed;
  });

  const windowRange = $derived(
    computeGridWindow({
      totalItems: cards?.length ?? 0,
      columns,
      rowHeight,
      rowGap,
      scrollTop,
      viewportHeight,
      overscanRows: OVERSCAN_ROWS,
      smallThreshold: SMALL_THRESHOLD,
      unmeasuredCap: UNMEASURED_CAP,
    }),
  );

  const visibleCards = $derived(
    cards === null
      ? []
      : windowRange.virtualized
        ? cards.slice(windowRange.startIndex, windowRange.endIndex)
        : cards,
  );

  /* Built only while the confirmation dialog is open so mounting 14k sellable
     cards never allocates an unused lookup map. */
  const cardNameByCode = $derived(
    pending === null
      ? null
      : new Map((cards ?? []).map(({ code, name }) => [code, name] as const)),
  );

  function measureGrid(): void {
    if (gridScroller === null || gridTrack === null) return;
    const nextHeight = gridScroller.clientHeight;
    if (nextHeight > 0 && nextHeight !== viewportHeight) {
      viewportHeight = nextHeight;
    }
    const nextColumns = measureGridColumns(gridTrack, columns);
    if (nextColumns !== columns) columns = nextColumns;
    const nextGap = measureRowGap(gridTrack, rowGap);
    if (nextGap !== rowGap) rowGap = nextGap;
    const sample = gridTrack.firstElementChild as HTMLElement | null;
    if (sample !== null) {
      const measured = Math.round(sample.getBoundingClientRect().height);
      if (measured > 40 && measured !== rowHeight) rowHeight = measured;
    }
  }

  function observeGrid(node: HTMLDivElement): { destroy: () => void } {
    gridScroller = node;
    let frame = 0;
    measureGrid();
    if (typeof requestAnimationFrame === "function") {
      frame = requestAnimationFrame(() => {
        frame = 0;
        measureGrid();
      });
    }
    const resizeObserver =
      typeof ResizeObserver === "function"
        ? new ResizeObserver(measureGrid)
        : null;
    resizeObserver?.observe(node);
    return {
      destroy: () => {
        if (frame !== 0 && typeof cancelAnimationFrame === "function") {
          cancelAnimationFrame(frame);
        }
        resizeObserver?.disconnect();
        if (gridScroller === node) gridScroller = null;
      },
    };
  }

  function handleScroll(): void {
    if (gridScroller === null) return;
    if (viewportHeight === 0 && gridScroller.clientHeight > 0) {
      viewportHeight = gridScroller.clientHeight;
    }
    const next = gridScroller.scrollTop;
    if (next !== scrollTop) scrollTop = next;
  }

  function decrement(code: number, rarity: ShopRarity): void {
    const cur = selected.get(code) ?? 0;
    if (cur <= 0) return;
    const next = cur - 1;
    if (next === 0) selected.delete(code);
    else selected.set(code, next);
    total -= sellPrices[rarity];
  }

  function increment(code: number, owned: number, rarity: ShopRarity): void {
    const cur = selected.get(code) ?? 0;
    if (cur >= owned) return;
    selected.set(code, cur + 1);
    total += sellPrices[rarity];
  }

  function confirm(): void {
    const items: SellItem[] = [];
    if (selected.size > 0 && cards !== null) {
      for (const card of cards) {
        const quantity = selected.get(card.code) ?? 0;
        if (quantity > 0) {
          items.push({ code: card.code, quantity, rarity: card.rarity });
        }
      }
    }
    /* Asked before the sale is dispatched, never after: once the reducer has
       the receipt the cards are gone, and a deck the player would have kept
       them for cannot be given them back. */
    const broken =
      storyState === null ? [] : decksBrokenBySale(storyState, items);
    if (broken.length === 0) {
      commit(items);
      return;
    }
    impact = broken;
    pending = items;
  }

  function commit(items: readonly SellItem[]): void {
    pending = null;
    onsell(items);
    selected.clear();
    total = 0;
  }

  function confirmSale(): void {
    if (pending !== null) commit(pending);
  }

  async function cancelSale(): Promise<void> {
    /* The steppers keep what they held: cancelling means the sale did not
       happen, not that the selection was thrown away. */
    pending = null;
    await tick();
    sellButton?.focus();
  }
</script>

<section
  class="shop-sell"
  data-cy="story-shop-sell"
  aria-label="Sell cards"
  inert={pending !== null}
>
  <header class="sell-header" data-cy="story-shop-sell-header">
    <button
      type="button"
      class="story-danger"
      data-cy="story-shop-sell-back"
      onclick={onback}>← Back</button
    >
  </header>

  {#if error !== null}
    <div class="state-block" role="alert" data-cy="story-shop-sell-error">
      <p data-cy="story-shop-sell-error-message">{error}</p>
      <button type="button" data-cy="story-shop-sell-retry" onclick={onretry}
        >Retry</button
      >
    </div>
  {:else if cards === null}
    <div class="state-block" aria-busy="true" data-cy="story-shop-sell-loading">
      <p data-cy="story-shop-sell-loading-text">Loading prices…</p>
    </div>
  {:else if cards.length === 0}
    <p class="empty" data-cy="story-shop-sell-empty">No cards owned yet.</p>
  {:else}
    <div
      class="sell-grid"
      data-cy="story-shop-sell-grid"
      use:observeGrid
      onscroll={handleScroll}
    >
      <div
        class="sell-grid-items"
        data-cy="story-shop-sell-grid-items"
        bind:this={gridTrack}
        style:padding-top={windowRange.paddingTop > 0
          ? `${windowRange.paddingTop}px`
          : undefined}
        style:padding-bottom={windowRange.paddingBottom > 0
          ? `${windowRange.paddingBottom}px`
          : undefined}
      >
        {#each visibleCards as card (card.code)}
          {@const qty = selected.get(card.code) ?? 0}
          <div
            class="sell-tile rarity-halo"
            data-rarity={card.rarity}
            data-cy={`story-shop-sell-card-${card.code}`}
          >
            <StoryCardTile
              name={card.name}
              imageUrl={card.imageUrl}
              dataCyPrefix="story-shop-sell"
              dataCyId={card.code}
            />
            <p class="card-name" data-cy={`story-shop-sell-name-${card.code}`}>
              {card.name}
            </p>
            <p class="owned" data-cy={`story-shop-sell-owned-${card.code}`}>
              Owned {card.owned}
            </p>
            <p class="price" data-cy={`story-shop-sell-price-${card.code}`}>
              {sellPrices[card.rarity]} DP
            </p>
            <div
              class="stepper"
              data-cy={`story-shop-sell-stepper-${card.code}`}
            >
              <button
                type="button"
                data-cy={`story-shop-sell-minus-${card.code}`}
                disabled={qty === 0}
                onclick={() => decrement(card.code, card.rarity)}>−</button
              >
              <span data-cy={`story-shop-sell-selected-${card.code}`}
                >{qty}</span
              >
              <button
                type="button"
                data-cy={`story-shop-sell-plus-${card.code}`}
                disabled={qty >= card.owned}
                onclick={() => increment(card.code, card.owned, card.rarity)}
                >+</button
              >
            </div>
          </div>
        {/each}
      </div>
    </div>
  {/if}

  {#if cards !== null && error === null}
    <footer class="sell-footer" data-cy="story-shop-sell-footer">
      <span data-cy="story-shop-sell-total">Total: {total} DP</span>
      <button
        type="button"
        data-cy="story-shop-sell-confirm"
        disabled={total === 0}
        bind:this={sellButton}
        onclick={confirm}>Sell</button
      >
    </footer>
  {/if}
</section>

{#if pending !== null}
  <SellImpactDialog
    decks={impact}
    cardNameOf={(code) => cardNameByCode?.get(code) ?? `Card ${code}`}
    onconfirm={confirmSale}
    oncancel={() => void cancelSale()}
  />
{/if}

<style>
  .shop-sell {
    display: flex;
    flex-direction: column;
    width: 100%;
    height: 100%;
    min-height: 0;
    overflow: hidden;
    padding: clamp(1rem, 4cqw, 2.5rem);
    gap: 1.25rem;
    background: var(--bg);
  }
  .sell-header {
    display: flex;
    align-items: center;
    gap: 1rem;
  }
  .sell-grid {
    flex: 1;
    min-height: 0;
    overflow: auto;
  }
  .sell-grid-items {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(10rem, 1fr));
    gap: 1rem;
    align-content: start;
  }
  .sell-tile {
    display: flex;
    flex-direction: column;
    gap: 0.4rem;
    padding: 0.75rem;
    border: 1px solid var(--border);
    border-radius: 0.5rem;
    background: var(--code-bg);
  }
  .card-name {
    margin: 0;
    font-weight: 600;
    font-size: 0.85rem;
    line-height: 1.3;
    min-height: 2.6em;
    overflow: hidden;
    display: -webkit-box;
    -webkit-line-clamp: 2;
    line-clamp: 2;
    -webkit-box-orient: vertical;
  }
  .owned,
  .price {
    margin: 0;
    font-size: 0.8rem;
    color: var(--muted);
  }
  .stepper {
    display: flex;
    align-items: center;
    gap: 0.4rem;
    margin-top: auto;
  }
  .stepper button {
    padding: 0.2rem 0.5rem;
    min-width: 2rem;
  }
  .stepper span {
    min-width: 1.5rem;
    text-align: center;
    font-weight: 700;
  }
  .sell-footer {
    display: flex;
    align-items: center;
    gap: 1rem;
    padding-top: 0.75rem;
    border-top: 1px solid var(--border);
    font-weight: 600;
  }
  .empty {
    color: var(--muted);
    margin: auto;
    text-align: center;
  }
  .state-block {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 1rem;
    padding: 3rem;
    text-align: center;
  }
</style>
