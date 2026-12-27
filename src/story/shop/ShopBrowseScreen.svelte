<script lang="ts">
  import {
    computeGridWindow,
    measureGridColumns,
    measureRowGap,
  } from "../components/virtual-window.ts";
  import { latestReleasedSets } from "./data/latest-sets.ts";
  import type { ShopSetEntry } from "./data/shop-set-data.ts";
  import SetTile from "./SetTile.svelte";
  import ShopSetDialog from "./ShopSetDialog.svelte";

  const SMALL_THRESHOLD = 60;
  const UNMEASURED_CAP = 24;
  const OVERSCAN_ROWS = 2;

  export let sets: readonly ShopSetEntry[] | null = null;
  export let error: string | null = null;
  export let dp = 0;
  export let onbuy: (setId: string, count: number) => void;
  export let onviewcards: (setId: string) => void = () => undefined;
  export let onretry: () => void = () => undefined;
  export let onback: () => void;
  export let imageUrlFor: (entry: ShopSetEntry) => string | null = (entry) =>
    entry.imageUrl ?? null;

  let dialogSetId: string | null = null;
  let scroller: HTMLElement | null = null;
  let gridEl: HTMLDivElement | null = null;
  let scrollTop = 0;
  let viewportHeight = 0;
  let gridOffsetTop = 0;
  let columns = 4;
  let rowHeight = 420;
  let rowGap = 12;

  $: latestRow = latestReleasedSets(sets ?? []);
  $: totalSets = sets?.length ?? 0;
  $: relativeScrollTop = Math.max(0, scrollTop - gridOffsetTop);
  $: windowRange = computeGridWindow({
    totalItems: totalSets,
    columns,
    rowHeight,
    rowGap,
    scrollTop: relativeScrollTop,
    viewportHeight,
    overscanRows: OVERSCAN_ROWS,
    smallThreshold: SMALL_THRESHOLD,
    unmeasuredCap: UNMEASURED_CAP,
  });
  $: visibleSets =
    sets === null
      ? []
      : windowRange.virtualized
        ? sets.slice(windowRange.startIndex, windowRange.endIndex)
        : sets;

  /* Art is optional, already resolved by the Story media port. */

  function measureLayout(): void {
    if (scroller === null) return;
    const nextHeight = scroller.clientHeight;
    if (nextHeight > 0 && nextHeight !== viewportHeight) {
      viewportHeight = nextHeight;
    }
    if (gridEl !== null) {
      const nextOffset = Math.max(
        0,
        Math.round(
          gridEl.getBoundingClientRect().top -
            scroller.getBoundingClientRect().top +
            scroller.scrollTop,
        ),
      );
      if (nextOffset !== gridOffsetTop) gridOffsetTop = nextOffset;

      const fallbackCols =
        scroller.clientWidth >= 1280 ? 4 : scroller.clientWidth <= 640 ? 1 : 2;
      const nextColumns = measureGridColumns(gridEl, fallbackCols);
      if (nextColumns !== columns) columns = nextColumns;

      const nextGap = measureRowGap(gridEl, rowGap);
      if (nextGap !== rowGap) rowGap = nextGap;

      const sample = gridEl.firstElementChild as HTMLElement | null;
      if (sample !== null) {
        const measured = Math.round(sample.getBoundingClientRect().height);
        if (measured > 60 && measured !== rowHeight) rowHeight = measured;
      } else if (gridEl.clientWidth > 0) {
        const tileWidth =
          (gridEl.clientWidth - Math.max(0, nextColumns - 1) * nextGap) /
          nextColumns;
        const estimated = Math.round((tileWidth * 16) / 9);
        if (estimated > 60 && estimated !== rowHeight) rowHeight = estimated;
      }
    }
  }

  function observeScroller(node: HTMLElement): { destroy: () => void } {
    scroller = node;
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
    return {
      destroy: () => {
        if (frame !== 0 && typeof cancelAnimationFrame === "function") {
          cancelAnimationFrame(frame);
        }
        resizeObserver?.disconnect();
        if (scroller === node) scroller = null;
      },
    };
  }

  function observeGrid(node: HTMLDivElement): { destroy: () => void } {
    gridEl = node;
    measureLayout();
    return {
      destroy: () => {
        if (gridEl === node) gridEl = null;
      },
    };
  }

  function handleScroll(): void {
    if (scroller === null) return;
    if (viewportHeight === 0 && scroller.clientHeight > 0) {
      viewportHeight = scroller.clientHeight;
    }
    const next = scroller.scrollTop;
    if (next !== scrollTop) scrollTop = next;
  }

  function openDialog(entry: ShopSetEntry): void {
    if (!entry.released) return;
    dialogSetId = entry.id;
  }

  $: dialogEntry =
    dialogSetId !== null
      ? (sets ?? []).find((s) => s.id === dialogSetId)
      : undefined;
</script>

<section
  class="shop-browse"
  aria-label="Set browser"
  data-cy="story-shop-browse"
  use:observeScroller
  onscroll={handleScroll}
>
  <header class="browse-header" data-cy="story-shop-browse-header">
    <button
      type="button"
      class="story-danger"
      data-cy="story-shop-browse-back"
      onclick={onback}>← Back</button
    >
  </header>

  {#if error !== null}
    <div class="state-block" role="alert" data-cy="story-shop-browse-error">
      <p data-cy="story-shop-browse-error-message">{error}</p>
      <button type="button" data-cy="story-shop-browse-retry" onclick={onretry}
        >Retry</button
      >
    </div>
  {:else if sets === null}
    <div
      class="state-block"
      aria-busy="true"
      data-cy="story-shop-browse-loading"
    >
      <p data-cy="story-shop-browse-loading-text">Loading sets…</p>
    </div>
  {:else}
    {#if latestRow.length > 0}
      <section
        aria-label="Latest released sets"
        data-cy="story-shop-latest-row"
      >
        <h2 class="row-heading" data-cy="story-shop-latest-row-heading">
          Latest Released
        </h2>
        <div class="latest-scroll" data-cy="story-shop-latest-scroll">
          {#each latestRow as set (set.id)}
            <SetTile
              {set}
              imageUrl={imageUrlFor(set)}
              variant="latest"
              onselect={() => openDialog(set)}
            />
          {/each}
        </div>
      </section>
    {/if}

    <section aria-label="All sets" data-cy="story-shop-set-grid-section">
      <h2 class="row-heading" data-cy="story-shop-set-grid-heading">
        All Sets
      </h2>
      <div
        class="set-grid"
        data-cy="story-shop-set-grid"
        use:observeGrid
        style:padding-top={windowRange.paddingTop > 0
          ? `${windowRange.paddingTop}px`
          : undefined}
        style:padding-bottom={windowRange.paddingBottom > 0
          ? `${windowRange.paddingBottom}px`
          : undefined}
      >
        {#each visibleSets as set (set.id)}
          <SetTile
            {set}
            imageUrl={imageUrlFor(set)}
            variant="set"
            onselect={() => openDialog(set)}
          />
        {/each}
      </div>
    </section>
  {/if}
</section>

{#if dialogSetId !== null && dialogEntry !== undefined}
  <ShopSetDialog
    set={dialogEntry}
    {dp}
    {onbuy}
    {onviewcards}
    onclose={() => {
      dialogSetId = null;
    }}
  />
{/if}

<style>
  .shop-browse {
    width: 100%;
    height: 100%;
    min-height: 0;
    overflow: auto;
    padding: clamp(1rem, 4cqw, 2.5rem);
    background:
      radial-gradient(circle at 70% 20%, var(--field-glow), transparent 30%),
      var(--bg);
  }

  .browse-header {
    display: flex;
    align-items: center;
    gap: 1rem;
    margin-bottom: 1.5rem;
  }

  .row-heading {
    margin: 0 0 0.75rem;
    font-size: 0.9rem;
    text-transform: uppercase;
    letter-spacing: 0.07em;
    color: var(--muted);
  }

  .latest-scroll {
    display: flex;
    gap: 0.75rem;
    overflow-x: auto;
    padding-bottom: 0.5rem;
    margin-bottom: 2rem;
  }

  /* Two columns is the tablet shape; the desktop the owner sizes for shows
     exactly four with the rest below the fold, and one narrow column is the
     phone. Nothing here caps the height — the page scrolls. */
  .set-grid {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 0.75rem;
    margin-bottom: 2rem;
  }

  @media (min-width: 1280px) {
    .set-grid {
      grid-template-columns: repeat(4, minmax(0, 1fr));
    }
  }

  @media (max-width: 640px) {
    .set-grid {
      grid-template-columns: minmax(0, 1fr);
    }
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
