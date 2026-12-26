<script lang="ts">
  import type { CardPreviewView } from "../../shared-svelte-ui/card-preview/index.ts";
  import type { CardImageSource } from "../../cards/images/index.ts";
  import CardPreviewHost from "../components/CardPreviewHost.svelte";
  import RaritySortButton from "../components/RaritySortButton.svelte";
  import StoryCardTile from "../components/StoryCardTile.svelte";
  import {
    computeSectionedGridWindow,
    measureGridColumns,
    measureRowGap,
    type SectionedGridSection,
  } from "../components/virtual-window.ts";
  import {
    groupByRarity,
    type RarityGrouping,
  } from "../collection/group-by-rarity.ts";
  import type { ShopRarity } from "../model/story-state.ts";

  interface SetCard {
    readonly key: string;
    readonly code: number;
    readonly name: string;
    /** The card's effect text, from the catalog rather than the set data — a
        set lists what it sells, not what a card does. Empty until the catalog
        lands, exactly as `imageUrl` is null until then. */
    readonly description: string;
    readonly imageUrl: string | null;
    readonly rarity: ShopRarity;
    readonly priceDp: number;
  }

  const SMALL_THRESHOLD = 60;
  const UNMEASURED_CAP = 36;
  const OVERSCAN_ROWS = 2;

  export let setName = "";
  export let dp = 0;
  export let singlesEnabled = true;
  export let cards: readonly SetCard[] = [];
  export let imageSource: CardImageSource | null = null;
  export let onbuysingle: (code: number, rarity: ShopRarity) => void = () =>
    undefined;
  export let onback: () => void = () => undefined;

  /* View state, not a preference: the set list opens in the order the set
     itself is packaged in, which is what an ungrouped list is for. */
  let rarityGrouping: RarityGrouping = "off";
  let previewKey: string | null = cards[0]?.key ?? null;

  let layoutEl: HTMLDivElement | null = null;
  let gridEl: HTMLDivElement | null = null;
  let trackEl: HTMLDivElement | null = null;
  let scrollTop = 0;
  let viewportHeight = 0;
  let trackOffsetTop = 0;
  let columns = 6;
  let rowHeight = 232;
  let rowGap = 12;
  let headingHeight = 28;

  let cachedCardsRef: readonly SetCard[] | null = null;
  let cachedCardByKey: Record<string, SetCard> | null = null;
  let encodedKeyCache: Record<string, string> = Object.create(null);
  let cachedCommonFirst: readonly SectionedGridSection<SetCard>[] | null = null;
  let cachedRarestFirst: readonly SectionedGridSection<SetCard>[] | null = null;
  let lastGrouping: RarityGrouping = rarityGrouping;

  function syncCards(nextCards: readonly SetCard[]): void {
    if (nextCards === cachedCardsRef) return;
    cachedCardsRef = nextCards;
    cachedCardByKey = null;
    encodedKeyCache = Object.create(null);
    cachedCommonFirst = null;
    cachedRarestFirst = null;
    resetScroll();
  }

  function encodedKeyOf(key: string): string {
    const existing = encodedKeyCache[key];
    if (existing !== undefined) return existing;
    const encoded = encodeURIComponent(key);
    encodedKeyCache[key] = encoded;
    return encoded;
  }

  function findCardByKey(
    source: readonly SetCard[],
    key: string | null,
  ): SetCard | null {
    if (source.length === 0) return null;
    if (key === null) return source[0] ?? null;
    if (source[0]!.key === key) return source[0]!;
    if (cachedCardByKey === null) {
      const byKey: Record<string, SetCard> = Object.create(null);
      for (let i = 0; i < source.length; i += 1) {
        const card = source[i]!;
        byKey[card.key] = card;
      }
      cachedCardByKey = byKey;
    }
    return cachedCardByKey[key] ?? source[0] ?? null;
  }

  function syncGrouping(nextGrouping: RarityGrouping): void {
    if (nextGrouping === lastGrouping) return;
    lastGrouping = nextGrouping;
    resetScroll();
  }

  $: syncCards(cards);
  $: syncGrouping(rarityGrouping);

  $: previewCard = findCardByKey(cards, previewKey);
  /* The shared panel the duel and the deck editor dock, built the way the
     collection screen builds it: deciding what to buy is reading a card, and
     the set list had no card text at all until it mounted this. */
  $: preview =
    previewCard === null
      ? null
      : ({
          key: previewCard.key,
          name: previewCard.name,
          description: previewCard.description,
          statsLine: null,
          imageUrl: null,
          imageAlt: previewCard.name,
          placeholderLabel: "Image unavailable",
        } satisfies CardPreviewView);

  $: sections = resolveSections(cards, rarityGrouping);
  $: gridWindow = computeSectionedGridWindow({
    sections,
    columns,
    rowHeight,
    rowGap,
    headingHeight,
    headingGap: rowGap,
    sectionGap: rowGap + 8,
    scrollTop: Math.max(0, scrollTop - trackOffsetTop),
    viewportHeight,
    overscanRows: OVERSCAN_ROWS,
    smallThreshold: SMALL_THRESHOLD,
    unmeasuredCap: UNMEASURED_CAP,
  });

  function resolveSections(
    items: readonly SetCard[],
    grouping: RarityGrouping,
  ): readonly SectionedGridSection<SetCard>[] {
    if (grouping === "off") {
      return [{ key: "all", hasHeading: false, items }];
    }
    if (cachedCommonFirst === null) {
      cachedCommonFirst = groupByRarity(items, "common-first").map((group) => ({
        key: group.rarity,
        hasHeading: true,
        items: group.cards,
      }));
    }
    if (grouping === "common-first") return cachedCommonFirst;
    if (cachedRarestFirst === null) {
      cachedRarestFirst = [...cachedCommonFirst].reverse();
    }
    return cachedRarestFirst;
  }

  function activeScroller(): HTMLElement | null {
    if (gridEl === null) return layoutEl;
    if (typeof getComputedStyle === "function") {
      const overflowY = getComputedStyle(gridEl).overflowY;
      if (overflowY === "visible" && layoutEl !== null) return layoutEl;
    }
    return gridEl;
  }

  function resetScroll(): void {
    scrollTop = 0;
    const host = activeScroller();
    if (host !== null && host.scrollTop !== 0) host.scrollTop = 0;
  }

  function measureLayout(): void {
    const host = activeScroller();
    if (host === null || trackEl === null) return;
    const nextHeight = host.clientHeight;
    if (nextHeight > 0 && nextHeight !== viewportHeight) {
      viewportHeight = nextHeight;
    }
    const nextOffset =
      host === gridEl
        ? 0
        : Math.max(
            0,
            Math.round(
              trackEl.getBoundingClientRect().top -
                host.getBoundingClientRect().top +
                host.scrollTop,
            ),
          );
    if (nextOffset !== trackOffsetTop) trackOffsetTop = nextOffset;

    const nextColumns = measureGridColumns(trackEl, columns);
    if (nextColumns !== columns) columns = nextColumns;
    const nextGap = measureRowGap(trackEl, rowGap);
    if (nextGap !== rowGap) rowGap = nextGap;

    const tile = trackEl.querySelector<HTMLElement>(".card-tile");
    if (tile !== null) {
      const measured = Math.round(tile.getBoundingClientRect().height);
      if (measured > 40 && measured !== rowHeight) rowHeight = measured;
    }
    const heading = trackEl.querySelector<HTMLElement>(".group-heading");
    if (heading !== null) {
      const measuredHeading = Math.round(
        heading.getBoundingClientRect().height,
      );
      if (measuredHeading > 10 && measuredHeading !== headingHeight) {
        headingHeight = measuredHeading;
      }
    }
  }

  function observeContainer(node: HTMLDivElement): { destroy: () => void } {
    gridEl = node;
    let frame = 0;
    measureLayout();
    if (typeof requestAnimationFrame === "function") {
      frame = requestAnimationFrame(() => {
        frame = 0;
        measureLayout();
      });
    }
    const resizeObserver =
      typeof ResizeObserver === "function"
        ? new ResizeObserver(measureLayout)
        : null;
    resizeObserver?.observe(node);
    if (layoutEl !== null) resizeObserver?.observe(layoutEl);
    return {
      destroy: () => {
        if (frame !== 0 && typeof cancelAnimationFrame === "function") {
          cancelAnimationFrame(frame);
        }
        resizeObserver?.disconnect();
        if (gridEl === node) gridEl = null;
      },
    };
  }

  function handleScroll(event: Event): void {
    const target = event.currentTarget as HTMLElement | null;
    const host = activeScroller();
    if (target === null || host !== target) return;
    if (viewportHeight === 0 && target.clientHeight > 0) {
      viewportHeight = target.clientHeight;
    }
    const next = target.scrollTop;
    if (next !== scrollTop) scrollTop = next;
  }
</script>

<div
  class="shop-cards"
  role="region"
  aria-label={setName || "Card list"}
  data-cy="story-shop-cards"
>
  <header class="cards-header" data-cy="story-shop-cards-header">
    <button
      type="button"
      class="story-danger"
      data-cy="story-shop-cards-back"
      onclick={onback}>← Back</button
    >
    <RaritySortButton
      grouping={rarityGrouping}
      dataCy="story-shop-cards-rarity-sort"
      onchange={(next) => {
        rarityGrouping = next;
      }}
    />
  </header>

  <div
    class="cards-layout"
    data-cy="story-shop-cards-layout"
    bind:this={layoutEl}
    onscroll={handleScroll}
  >
    <aside class="cards-preview" data-cy="story-shop-cards-preview">
      <CardPreviewHost
        code={previewCard?.code ?? null}
        {preview}
        {imageSource}
        dataCyPrefix="story-shop-card-preview"
        emptyLabel="Hover a card to see its details."
      />
      {#if previewCard !== null}
        <!-- What the panel has no vocabulary for: rarity is the set's fact
             about this printing, not the card's, and it is what the price is
             read against. -->
        <p class="preview-rarity" data-cy="story-shop-cards-preview-rarity">
          {previewCard.rarity}
        </p>
      {/if}
    </aside>

    <div
      class="cards-grid"
      data-cy="story-shop-cards-grid"
      use:observeContainer
      onscroll={handleScroll}
    >
      <div
        class="cards-grid-track"
        data-cy="story-shop-cards-grid-track"
        bind:this={trackEl}
        style:padding-top={gridWindow.paddingTop > 0
          ? `${gridWindow.paddingTop}px`
          : undefined}
        style:padding-bottom={gridWindow.paddingBottom > 0
          ? `${gridWindow.paddingBottom}px`
          : undefined}
      >
        {#each gridWindow.sections as section (section.key)}
          {#if section.showHeading}
            <h2
              class="group-heading rarity-halo"
              data-rarity={section.key}
              data-cy={`story-shop-cards-group-${section.key}`}
            >
              {section.key}
            </h2>
          {/if}
          {#each section.items as card (card.key)}
            {@const encodedKey = encodedKeyOf(card.key)}
            <!-- svelte-ignore a11y_no_noninteractive_tabindex (card details stay keyboard-previewable even when buying is disabled) -->
            <div
              class="card-tile rarity-halo"
              data-cy={`story-shop-card-${encodedKey}`}
              data-rarity={card.rarity}
              role="group"
              tabindex="0"
              aria-label={card.name}
              onmouseenter={() => {
                previewKey = card.key;
              }}
              onfocusin={() => {
                previewKey = card.key;
              }}
            >
              <StoryCardTile
                name={card.name}
                imageUrl={card.imageUrl}
                dataCyPrefix="story-shop-card"
                dataCyId={encodedKey}
              />
              <span
                class="card-name"
                data-cy={`story-shop-card-name-${encodedKey}`}>{card.name}</span
              >
              <button
                type="button"
                class="buy-btn"
                data-cy={`story-shop-card-buy-${encodedKey}`}
                disabled={!singlesEnabled || dp < card.priceDp}
                onclick={() => onbuysingle(card.code, card.rarity)}
                >{card.priceDp} DP</button
              >
            </div>
          {/each}
        {/each}
      </div>
    </div>
  </div>
</div>

<style>
  .shop-cards {
    width: 100%;
    height: 100%;
    min-height: 0;
    display: flex;
    flex-direction: column;
    overflow: hidden;
    padding: clamp(1rem, 4cqw, 2rem);
    background:
      radial-gradient(circle at 30% 20%, var(--field-glow), transparent 30%),
      var(--bg);
  }

  .cards-header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 1rem;
    margin-bottom: 1.5rem;
  }

  .cards-layout {
    display: grid;
    grid-template-columns: minmax(14rem, 1fr) 3fr;
    gap: 1.5rem;
    flex: 1;
    min-height: 0;
    overflow: hidden;
  }

  /* Chrome-free, like the collection screen's column: the shared panel brings
     its own border and background, and a second frame around it would draw the
     preview twice. */
  .cards-preview {
    position: sticky;
    top: 0;
    align-self: start;
    display: flex;
    flex-direction: column;
    gap: 0.5rem;
  }

  .preview-rarity {
    margin: 0;
    font-size: 0.78rem;
    color: var(--muted);
    text-transform: capitalize;
  }

  .cards-grid {
    min-height: 0;
    overflow-y: auto;
  }

  .cards-grid-track {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(7.5rem, 1fr));
    gap: 0.75rem;
    align-content: start;
  }

  /* The heading sits in the tile grid rather than in a section of its own, so
     one scroller and one column track still describe the whole list. */
  .group-heading {
    grid-column: 1 / -1;
    margin: 0.5rem 0 0;
    padding: 0.2rem 0.5rem;
    border-radius: 0.4rem;
    font-size: 0.75rem;
    font-weight: 800;
    letter-spacing: 0.12em;
    text-transform: uppercase;
  }

  .card-tile {
    display: flex;
    flex-direction: column;
    gap: 0.4rem;
    padding: 0.5rem;
    border: 1px solid var(--story-border);
    border-radius: 0.5rem;
    background: color-mix(in srgb, var(--bg) 85%, transparent);
  }

  @media (prefers-reduced-motion: no-preference) {
    .card-tile:hover,
    .card-tile:focus-within {
      transform: scale(1.6);
      z-index: 10;
      position: relative;
    }
  }

  .card-name {
    font-size: 0.65rem;
    font-weight: 600;
    line-height: 1.2;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .buy-btn {
    width: 100%;
    min-height: 28px;
    padding: 0.2rem 0.4rem;
    font-size: 0.65rem;
    font-weight: 700;
  }

  @media (max-width: 48rem) {
    .cards-layout {
      grid-template-columns: minmax(0, 1fr);
      overflow-y: auto;
    }
    .cards-preview {
      position: static;
    }
    .cards-grid {
      overflow: visible;
    }
  }
</style>
