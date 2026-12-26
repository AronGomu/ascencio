<script lang="ts">
  import {
    computeListWindow,
    measureRowGap,
  } from "../components/virtual-window.ts";
  import OverlayShell from "./OverlayShell.svelte";

  const SMALL_THRESHOLD = 100;
  const UNMEASURED_CAP = 50;
  const OVERSCAN = 8;

  export let entries: readonly {
    readonly speaker: string | null;
    readonly text: string;
  }[] = [];
  export let onclose: () => void = () => undefined;
  export let restoreFocusTo: HTMLElement | null = null;

  let scroller: HTMLDivElement | null = null;
  let listEl: HTMLOListElement | null = null;
  let scrollTop = 0;
  let viewportHeight = 0;
  let itemHeight = 68;
  let itemGap = 12;
  let heightMeasured = false;

  $: windowRange = computeListWindow({
    totalItems: entries.length,
    itemHeight,
    itemGap,
    scrollTop,
    viewportHeight,
    overscan: OVERSCAN,
    smallThreshold: SMALL_THRESHOLD,
    unmeasuredCap: UNMEASURED_CAP,
  });

  $: visibleEntries = buildVisibleEntries(
    entries,
    windowRange.startIndex,
    windowRange.endIndex,
  );

  function buildVisibleEntries(
    all: typeof entries,
    start: number,
    end: number,
  ): readonly {
    readonly index: number;
    readonly entry: (typeof entries)[number];
  }[] {
    const slice: {
      readonly index: number;
      readonly entry: (typeof entries)[number];
    }[] = [];
    for (let index = start; index < end; index += 1) {
      slice.push({ index, entry: all[index]! });
    }
    return slice;
  }

  function measure(): void {
    if (scroller === null) return;
    const nextHeight = scroller.clientHeight;
    if (nextHeight > 0 && nextHeight !== viewportHeight) {
      viewportHeight = nextHeight;
    }
    if (listEl !== null) {
      const nextGap = measureRowGap(listEl, itemGap);
      if (nextGap !== itemGap) itemGap = nextGap;
      if (!heightMeasured && listEl.children.length > 0) {
        const sampleCount = Math.min(8, listEl.children.length);
        let sum = 0;
        for (let i = 0; i < sampleCount; i += 1) {
          sum += listEl.children[i]!.getBoundingClientRect().height;
        }
        const avg = Math.round(sum / sampleCount);
        if (Number.isFinite(avg) && avg >= 32 && avg <= 240) {
          itemHeight = avg;
          heightMeasured = true;
        }
      }
    }
  }

  function observeScroll(node: HTMLDivElement): { destroy: () => void } {
    scroller = node;
    let frame = 0;
    measure();
    if (typeof requestAnimationFrame === "function") {
      frame = requestAnimationFrame(() => {
        frame = 0;
        measure();
      });
    }
    const resizeObserver =
      typeof ResizeObserver === "function" ? new ResizeObserver(measure) : null;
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

  function handleScroll(): void {
    if (scroller === null) return;
    if (viewportHeight === 0 && scroller.clientHeight > 0) {
      viewportHeight = scroller.clientHeight;
    }
    const next = scroller.scrollTop;
    if (next !== scrollTop) scrollTop = next;
  }
</script>

<OverlayShell
  title="Dialogue history"
  labelId="history-title"
  {onclose}
  {restoreFocusTo}
>
  <p data-cy="story-history-caption">Current scene · oldest to newest</p>
  {#if entries.length === 0}<p class="empty" data-cy="story-history-empty">
      No dialogue in this scene yet.
    </p>{:else}<div
      class="history-scroll"
      data-cy="story-history-scroll"
      use:observeScroll
      onscroll={handleScroll}
    >
      <ol
        data-cy="story-history-list"
        bind:this={listEl}
        start={windowRange.startIndex + 1}
        style:padding-top={windowRange.paddingTop > 0
          ? `${windowRange.paddingTop}px`
          : undefined}
        style:padding-bottom={windowRange.paddingBottom > 0
          ? `${windowRange.paddingBottom}px`
          : undefined}
      >
        {#each visibleEntries as item (`${item.entry.speaker}-${item.entry.text}-${item.index}`)}<li
            data-cy={`story-history-entry-${item.index}`}
          >
            <strong data-cy={`story-history-speaker-${item.index}`}
              >{item.entry.speaker ?? "Narration"}</strong
            ><span data-cy={`story-history-text-${item.index}`}
              >{item.entry.text}</span
            >
          </li>{/each}
      </ol>
    </div>{/if}
</OverlayShell>

<style>
  .history-scroll {
    max-height: min(36rem, calc(100cqh - 12rem));
    overflow-y: auto;
  }
  ol {
    display: grid;
    gap: 0.75rem;
    padding-left: 1.5rem;
  }
  li {
    padding: 0.75rem;
    border-left: 2px solid var(--story-accent);
  }
  li strong,
  li span {
    display: block;
  }
  .empty {
    color: var(--story-muted);
  }
</style>
