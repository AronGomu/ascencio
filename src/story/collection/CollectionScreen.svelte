<script lang="ts">
  import type { CardOwnership } from "../../decks/validation/index.ts";
  import type { DeckBuilderCardView } from "../../decks/catalog/index.ts";
  import type { CardPreviewView } from "../../shared-svelte-ui/card-preview/index.ts";
  import type { CardImageSource } from "../../cards/images/index.ts";
  import CardPreviewHost from "../components/CardPreviewHost.svelte";
  import StoryCardTile from "../components/StoryCardTile.svelte";
  import {
    computeSectionedGridWindow,
    measureGridColumns,
    measureRowGap,
    type SectionedGridSection,
  } from "../components/virtual-window.ts";
  import type { ShopRarity } from "../model/story-state.ts";
  import { byName, RARITY_ORDER } from "./group-by-rarity.ts";
  /* Scoped to `.story-app`, so the rarity halo tokens and the button styling
     travel with this screen wherever the shell mounts it. */
  import "../styles.css";

  /** What the context browsing owns. Free play's answers `Infinity` for every
      code, which is why no count is rendered there: "you own ∞ copies" is not
      a fact about a collection, it is the absence of one. */
  export let ownership: CardOwnership;
  export let cards: readonly DeckBuilderCardView[];
  export let rarityByCode: ReadonlyMap<number, ShopRarity>;
  export let imageSource: CardImageSource | null = null;
  export let onback: () => void = () => undefined;

  interface CollectionEntry {
    readonly card: DeckBuilderCardView;
    readonly name: string;
    readonly rarity: ShopRarity;
    /** Copies owned, or `0` in free play, where nothing is counted. */
    readonly owned: number;
  }

  /* The whole database is 14,794 cards, so free play's list is never rendered
     whole: real browsers window only the visible rows plus overscan so
     off-screen tiles unmount and release their image leases. Environments
     without layout observers (JSDOM) retain the bounded `FALLBACK_CAP`. */
  const SMALL_THRESHOLD = 60;
  const INITIAL_WINDOW_CAP = 30;
  const FALLBACK_CAP = 200;
  const OVERSCAN_ROWS = 1;

  const observerSupported =
    typeof ResizeObserver === "function" &&
    typeof IntersectionObserver === "function";

  let showAll = false;
  let grouped = true;
  let selected: DeckBuilderCardView | null = null;
  let layoutEl: HTMLDivElement | null = null;
  let scroller: HTMLDivElement | null = null;
  let trackEl: HTMLDivElement | null = null;
  let scrollTop = 0;
  let viewportHeight = 0;
  let trackOffsetTop = 0;
  let columns = 6;
  let rowHeight = 206;
  let rowGap = 12;
  let headingHeight = 26;
  let headingGap = 10;
  let sectionGap = 20;

  let prevCards: readonly DeckBuilderCardView[] = cards;
  let prevOwnership: CardOwnership = ownership;
  let prevShowAll = showAll;
  let prevGrouped = grouped;

  let cachedEntriesRef: readonly CollectionEntry[] | null = null;
  let cachedGroupedSections:
    readonly SectionedGridSection<CollectionEntry>[] | null = null;
  let cachedUngroupedSections:
    readonly SectionedGridSection<CollectionEntry>[] | null = null;

  $: unlimited = ownership.isUnlimited;

  function syncSourceChanges(
    nextCards: readonly DeckBuilderCardView[],
    nextOwnership: CardOwnership,
    nextShowAll: boolean,
  ): void {
    if (
      nextCards === prevCards &&
      nextOwnership === prevOwnership &&
      nextShowAll === prevShowAll
    )
      return;
    const cardsChanged = nextCards !== prevCards;
    prevCards = nextCards;
    prevOwnership = nextOwnership;
    prevShowAll = nextShowAll;
    if (selected !== null) {
      if (
        !nextOwnership.isUnlimited &&
        !nextShowAll &&
        nextOwnership.ownedCount(selected.code) <= 0
      ) {
        selected = null;
      } else if (cardsChanged) {
        const selectedCode = selected.code;
        let present = false;
        for (let i = 0; i < nextCards.length; i += 1) {
          if (nextCards[i]!.code === selectedCode) {
            present = true;
            break;
          }
        }
        if (!present) selected = null;
      }
    }
    resetScroll();
  }

  function syncGroupedChange(nextGrouped: boolean): void {
    if (nextGrouped === prevGrouped) return;
    prevGrouped = nextGrouped;
    resetScroll();
  }

  /* Verify selected card membership only when the source list inputs change,
     never on hover/click/focus and without allocating a 14,794-element Set. */
  $: syncSourceChanges(cards, ownership, showAll);
  $: syncGroupedChange(grouped);

  /* Free play owns everything, so its list is the database and the show-all
     control has nothing to add — it is not offered there at all. */
  $: listed =
    unlimited || showAll
      ? cards
      : cards.filter(({ code }) => ownership.ownedCount(code) > 0);
  /* Deliberately reads neither the selection nor the scroll offset: a hover,
     a click or a scroll must not re-walk the database. */
  $: entries = buildEntries(listed, rarityByCode, unlimited, ownership);
  $: total = entries.length;
  $: sections = resolveSections(entries, grouped);
  $: gridWindow = computeSectionedGridWindow({
    sections,
    columns,
    rowHeight,
    rowGap,
    headingHeight,
    headingGap,
    sectionGap,
    scrollTop: Math.max(0, scrollTop - trackOffsetTop),
    viewportHeight: observerSupported ? viewportHeight : 0,
    overscanRows: OVERSCAN_ROWS,
    smallThreshold: observerSupported ? SMALL_THRESHOLD : FALLBACK_CAP,
    unmeasuredCap: observerSupported ? INITIAL_WINDOW_CAP : FALLBACK_CAP,
    includeUnmeasuredPadding: observerSupported,
  });
  $: truncated = !observerSupported && total > FALLBACK_CAP;
  $: preview =
    selected === null
      ? null
      : ({
          key: String(selected.code),
          name: selected.name,
          description: selected.description,
          statsLine: null,
          imageUrl: null,
          imageAlt: selected.name,
          placeholderLabel: "Image unavailable",
        } satisfies CardPreviewView);

  function buildEntries(
    source: readonly DeckBuilderCardView[],
    rarities: ReadonlyMap<number, ShopRarity>,
    isUnlimited: boolean,
    owner: CardOwnership,
  ): readonly CollectionEntry[] {
    const out = new Array<CollectionEntry>(source.length);
    for (let i = 0; i < source.length; i += 1) {
      const card = source[i]!;
      const code = card.code;
      out[i] = {
        card,
        name: card.name,
        rarity: rarities.get(code) ?? "common",
        owned: isUnlimited ? 0 : owner.ownedCount(code),
      };
    }
    return out;
  }

  function resolveSections(
    source: readonly CollectionEntry[],
    byRarity: boolean,
  ): readonly SectionedGridSection<CollectionEntry>[] {
    if (source !== cachedEntriesRef) {
      cachedEntriesRef = source;
      cachedGroupedSections = null;
      cachedUngroupedSections = null;
    }
    if (source.length === 0) return [];

    if (byRarity) {
      if (cachedGroupedSections === null) {
        const buckets: Partial<Record<ShopRarity, CollectionEntry[]>> =
          Object.create(null);
        for (let i = 0; i < source.length; i += 1) {
          const entry = source[i]!;
          const bucket = buckets[entry.rarity];
          if (bucket === undefined) buckets[entry.rarity] = [entry];
          else bucket.push(entry);
        }
        const built: SectionedGridSection<CollectionEntry>[] = [];
        for (const rarity of RARITY_ORDER) {
          const bucket = buckets[rarity];
          if (bucket === undefined) continue;
          bucket.sort(byName);
          built.push({ key: rarity, hasHeading: true, items: bucket });
        }
        cachedGroupedSections = built;
      }
      return cachedGroupedSections;
    }

    if (cachedUngroupedSections === null) {
      const sorted = [...source].sort(byName);
      cachedUngroupedSections = [
        { key: "all", hasHeading: false, items: sorted },
      ];
    }
    return cachedUngroupedSections;
  }

  function activeScroller(): HTMLElement | null {
    if (scroller === null) return layoutEl;
    if (typeof getComputedStyle === "function") {
      if (
        getComputedStyle(scroller).overflowY === "visible" &&
        layoutEl !== null
      )
        return layoutEl;
    }
    return scroller;
  }

  function resetScroll(): void {
    scrollTop = 0;
    const host = activeScroller();
    if (host !== null && host.scrollTop !== 0) host.scrollTop = 0;
  }

  function measureLayout(): void {
    if (!observerSupported) return;
    const host = activeScroller();
    if (host === null || trackEl === null) return;
    const nextHeight = host.clientHeight;
    if (nextHeight > 0 && nextHeight !== viewportHeight) {
      viewportHeight = nextHeight;
    }
    const nextOffset =
      host === scroller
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

    const tilesGrid = trackEl.querySelector<HTMLElement>(".collection-tiles");
    if (tilesGrid !== null) {
      const nextColumns = measureGridColumns(tilesGrid, columns);
      if (nextColumns !== columns) columns = nextColumns;
      const nextGap = measureRowGap(tilesGrid, rowGap);
      if (nextGap !== rowGap) rowGap = nextGap;
    }
    const tile = trackEl.querySelector<HTMLElement>(".collection-tile");
    if (tile !== null) {
      const measured = Math.round(tile.getBoundingClientRect().height);
      if (measured > 40 && measured !== rowHeight) rowHeight = measured;
    }
    const heading = trackEl.querySelector<HTMLElement>(".collection-rarity");
    if (heading !== null) {
      const rect = heading.getBoundingClientRect();
      const measuredHeading = Math.round(rect.height);
      if (measuredHeading > 10 && measuredHeading !== headingHeight) {
        headingHeight = measuredHeading;
      }
      if (typeof getComputedStyle === "function") {
        const mb = Number.parseFloat(getComputedStyle(heading).marginBottom);
        if (Number.isFinite(mb) && mb >= 0 && Math.round(mb) !== headingGap) {
          headingGap = Math.round(mb);
        }
      }
    }
    const section = trackEl.querySelector<HTMLElement>(".collection-section");
    if (section !== null && typeof getComputedStyle === "function") {
      const mb = Number.parseFloat(getComputedStyle(section).marginBottom);
      if (Number.isFinite(mb) && mb >= 0 && Math.round(mb) !== sectionGap) {
        sectionGap = Math.round(mb);
      }
    }
  }

  function observeGrid(node: HTMLDivElement): { destroy: () => void } {
    scroller = node;
    if (!observerSupported) {
      return {
        destroy: () => {
          if (scroller === node) scroller = null;
        },
      };
    }
    let frame = 0;
    measureLayout();
    if (typeof requestAnimationFrame === "function") {
      frame = requestAnimationFrame(() => {
        frame = 0;
        measureLayout();
      });
    }
    const resizeObserver = new ResizeObserver(measureLayout);
    resizeObserver.observe(node);
    if (layoutEl !== null) resizeObserver.observe(layoutEl);
    return {
      destroy: () => {
        if (frame !== 0 && typeof cancelAnimationFrame === "function") {
          cancelAnimationFrame(frame);
        }
        resizeObserver.disconnect();
        if (scroller === node) scroller = null;
      },
    };
  }

  function handleScroll(event: Event): void {
    if (!observerSupported) return;
    const target = event.currentTarget as HTMLElement | null;
    const host = activeScroller();
    if (target === null || host !== target) return;
    const next = target.scrollTop;
    if (next !== scrollTop) scrollTop = next;
  }

  function select(card: DeckBuilderCardView): void {
    selected = card;
  }
</script>

<div class="story-app collection" data-cy="collection-screen">
  <header class="collection-header" data-cy="collection-header">
    <button
      type="button"
      class="story-danger"
      data-cy="collection-back"
      onclick={onback}>← Back</button
    >
    <h1 data-cy="collection-heading">
      {unlimited ? "Card database" : "Your collection"}
    </h1>
  </header>

  <div class="collection-controls" data-cy="collection-controls">
    {#if !unlimited}
      <label class="toggle" data-cy="collection-show-all-field">
        <input
          type="checkbox"
          data-cy="collection-show-all"
          bind:checked={showAll}
        />
        Show every existing card
      </label>
    {/if}
    <label class="toggle" data-cy="collection-group-field">
      <input
        type="checkbox"
        data-cy="collection-group-toggle"
        bind:checked={grouped}
      />
      Group by rarity
    </label>
    <p class="collection-summary" data-cy="collection-summary">
      {gridWindow.renderedCount} of {total} cards
    </p>
  </div>

  <div
    class="collection-layout"
    data-cy="collection-layout"
    bind:this={layoutEl}
    onscroll={handleScroll}
  >
    <aside class="collection-preview" data-cy="collection-preview">
      <CardPreviewHost
        code={selected?.code ?? null}
        {preview}
        {imageSource}
        dataCyPrefix="collection-preview-card"
        emptyLabel="Hover a card to see its details."
      />
    </aside>

    <div
      class="collection-grid"
      data-cy="collection-grid"
      use:observeGrid
      onscroll={handleScroll}
    >
      {#if total === 0}
        <p class="collection-empty" data-cy="collection-empty">
          {unlimited
            ? "The card database is empty."
            : "You do not own any cards yet."}
        </p>
      {/if}
      <div
        class="collection-virtual-track"
        data-cy="collection-virtual-track"
        bind:this={trackEl}
        style:padding-top={gridWindow.paddingTop > 0
          ? `${gridWindow.paddingTop}px`
          : undefined}
        style:padding-bottom={gridWindow.paddingBottom > 0
          ? `${gridWindow.paddingBottom}px`
          : undefined}
      >
        {#each gridWindow.sections as section (section.key)}
          <section
            class="collection-section"
            data-cy={`collection-section-${section.key}`}
          >
            {#if section.showHeading}
              <h2
                class="collection-rarity rarity-halo"
                data-rarity={section.key}
                data-cy={`collection-rarity-${section.key}`}
              >
                {section.key}
              </h2>
            {/if}
            <div
              class="collection-tiles"
              data-cy={`collection-tiles-${section.key}`}
            >
              {#each section.items as entry (entry.card.code)}
                <button
                  type="button"
                  class="collection-tile rarity-halo"
                  class:collection-tile--unowned={!unlimited &&
                    entry.owned === 0}
                  data-rarity={entry.rarity}
                  data-cy={`collection-card-${entry.card.code}`}
                  aria-label={entry.name}
                  onclick={() => select(entry.card)}
                  onmouseenter={() => select(entry.card)}
                  onfocus={() => select(entry.card)}
                >
                  <StoryCardTile
                    name={entry.name}
                    imageUrl={entry.card.imageUrl}
                    code={entry.card.code}
                    {imageSource}
                    dataCyPrefix="collection"
                    dataCyId={entry.card.code}
                  />
                  <span
                    class="tile-name"
                    data-cy={`collection-name-${entry.card.code}`}
                    >{entry.name}</span
                  >
                  {#if entry.owned > 0}
                    <span
                      class="tile-count"
                      data-cy={`collection-count-${entry.card.code}`}
                      >{entry.owned}</span
                    >
                  {/if}
                </button>
              {/each}
            </div>
          </section>
        {/each}
      </div>
      <div class="collection-sentinel" data-cy="collection-sentinel"></div>
      {#if truncated}
        <p class="collection-truncated" data-cy="collection-truncated">
          Showing the first {FALLBACK_CAP} of {total} cards.
        </p>
      {/if}
    </div>
  </div>
</div>

<style>
  .collection {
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

  .collection-header {
    display: flex;
    align-items: center;
    gap: 1rem;
    margin-bottom: 1rem;
  }

  .collection-header h1 {
    flex: 1;
    margin: 0;
    font-size: clamp(1.25rem, 4cqw, 2rem);
  }

  .collection-controls {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 1rem;
    margin-bottom: 1rem;
  }

  .toggle {
    display: inline-flex;
    align-items: center;
    gap: 0.4rem;
    font-size: 0.85rem;
  }

  .collection-summary {
    margin: 0 0 0 auto;
    color: var(--muted);
    font-size: 0.78rem;
  }

  /* The same two-column split the set list uses: a sticky preview beside a
     scrolling grid of tiles. */
  .collection-layout {
    display: grid;
    grid-template-columns: minmax(14rem, 1fr) 3fr;
    gap: 1.5rem;
    flex: 1;
    min-height: 0;
    overflow: hidden;
  }

  .collection-preview {
    position: sticky;
    top: 0;
    align-self: start;
  }

  .collection-grid {
    min-height: 0;
    overflow-y: auto;
  }

  .collection-section {
    margin-bottom: 1.25rem;
  }

  .collection-rarity {
    margin: 0 0 0.6rem;
    padding: 0.2rem 0.5rem;
    border-radius: 0.4rem;
    font-size: 0.75rem;
    font-weight: 800;
    letter-spacing: 0.12em;
    text-transform: uppercase;
  }

  .collection-tiles {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(7.5rem, 1fr));
    gap: 0.75rem;
    align-content: start;
  }

  /* Tile proportions and spacing are the set list's; the element is a button
     because a tile is selectable here, so the story's own button styling has
     to be undone rather than inherited. */
  .collection-tile {
    display: flex;
    flex-direction: column;
    gap: 0.4rem;
    min-height: 0;
    padding: 0.5rem;
    border: 1px solid var(--story-border);
    border-radius: 0.5rem;
    background: color-mix(in srgb, var(--bg) 85%, transparent);
    color: var(--story-text);
    font-weight: 400;
    text-align: left;
  }

  .collection-tile--unowned {
    opacity: 0.4;
  }

  @media (prefers-reduced-motion: no-preference) {
    .collection-tile:hover,
    .collection-tile:focus-visible {
      transform: scale(1.6);
      z-index: 10;
      position: relative;
    }
  }

  .tile-name {
    font-size: 0.65rem;
    font-weight: 600;
    line-height: 1.2;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .tile-count {
    font-size: 0.7rem;
    font-weight: 800;
    color: var(--story-accent);
  }

  .tile-count::before {
    content: "×";
  }

  .collection-sentinel {
    height: 1px;
  }

  .collection-empty,
  .collection-truncated {
    margin: 0;
    color: var(--muted);
    font-size: 0.85rem;
  }

  @media (max-width: 48rem) {
    .collection-layout {
      grid-template-columns: minmax(0, 1fr);
      overflow-y: auto;
    }
    .collection-preview {
      position: static;
    }
    .collection-grid {
      overflow: visible;
    }
  }
</style>
