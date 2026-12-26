<script lang="ts">
  import { tick } from "svelte";
  import type { DuelLogEntry } from "../../stores/duel-store.ts";
  import { computeDuelLogWindow } from "./duel-log-window.ts";

  const SMALL_THRESHOLD = 150;
  const UNMEASURED_TAIL_CAP = 60;
  const OVERSCAN = 12;
  const BOTTOM_SNAP_PX = 36;

  export let entries: readonly DuelLogEntry[] = [];

  let scrollEl: HTMLDivElement | null = null;
  let listEl: HTMLOListElement | null = null;
  let scrollTop = 0;
  let viewportHeight = 0;
  let rowHeight = 28;
  let followTail = true;
  let lastLength = 0;
  let lastTailSequence = -1;
  let rowHeightMeasured = false;

  $: latestEntry = entries.at(-1);
  $: latestText = latestEntry?.kind === "activity" ? latestEntry.text : "";
  $: windowRange = computeDuelLogWindow({
    totalEntries: entries.length,
    rowHeight,
    scrollTop,
    viewportHeight,
    overscan: OVERSCAN,
    smallThreshold: SMALL_THRESHOLD,
    unmeasuredTailCap: UNMEASURED_TAIL_CAP,
    followTail,
  });
  $: visibleEntries = windowRange.virtualized
    ? entries.slice(windowRange.startIndex, windowRange.endIndex)
    : entries;

  function syncTail(length: number, tailSeq: number): void {
    if (length === lastLength && tailSeq === lastTailSequence) return;
    lastLength = length;
    lastTailSequence = tailSeq;
    if (followTail && scrollEl !== null) {
      void tick().then(scrollToBottom);
    }
  }

  $: syncTail(entries.length, latestEntry?.logSequence ?? -1);

  function measureViewport(): void {
    if (scrollEl === null) return;
    const nextHeight = scrollEl.clientHeight;
    if (nextHeight > 0 && nextHeight !== viewportHeight) {
      viewportHeight = nextHeight;
    }
    if (!rowHeightMeasured && listEl !== null && listEl.children.length > 0) {
      const sampleCount = Math.min(8, listEl.children.length);
      const firstRect = listEl.children[0]!.getBoundingClientRect();
      const lastRect =
        listEl.children[sampleCount - 1]!.getBoundingClientRect();
      const avg = (lastRect.bottom - firstRect.top) / sampleCount;
      if (Number.isFinite(avg) && avg >= 18 && avg <= 64) {
        rowHeight = Math.round(avg);
        rowHeightMeasured = true;
      }
    }
  }

  function scrollToBottom(): void {
    if (scrollEl === null || !followTail) return;
    const target = Math.max(0, scrollEl.scrollHeight - scrollEl.clientHeight);
    if (Math.abs(scrollEl.scrollTop - target) > 1) {
      scrollEl.scrollTop = scrollEl.scrollHeight;
      scrollTop = scrollEl.scrollTop;
    }
  }

  function observeScroll(node: HTMLDivElement): { destroy: () => void } {
    scrollEl = node;
    let frame = 0;
    const measureAndPin = () => {
      measureViewport();
      if (followTail) scrollToBottom();
    };
    measureAndPin();
    if (typeof requestAnimationFrame === "function") {
      frame = requestAnimationFrame(() => {
        frame = 0;
        measureAndPin();
      });
    }
    const resizeObserver =
      typeof ResizeObserver === "function"
        ? new ResizeObserver(measureAndPin)
        : null;
    resizeObserver?.observe(node);
    return {
      destroy: () => {
        if (frame !== 0 && typeof cancelAnimationFrame === "function") {
          cancelAnimationFrame(frame);
        }
        resizeObserver?.disconnect();
        if (scrollEl === node) scrollEl = null;
      },
    };
  }

  function handleScroll(): void {
    if (scrollEl === null) return;
    if (viewportHeight === 0 && scrollEl.clientHeight > 0) {
      viewportHeight = scrollEl.clientHeight;
    }
    const nextTop = scrollEl.scrollTop;
    const distanceFromBottom =
      scrollEl.scrollHeight - nextTop - scrollEl.clientHeight;
    followTail = distanceFromBottom <= BOTTOM_SNAP_PX;
    if (nextTop !== scrollTop) scrollTop = nextTop;
  }
</script>

<section
  class="event-log"
  aria-labelledby="event-log-heading"
  data-cy="duel-log"
>
  <div class="section-heading" data-cy="duel-log-heading-row">
    <div data-cy="duel-log-title">
      <p class="eyebrow" data-cy="duel-log-eyebrow">Latest activity</p>
      <h2 id="event-log-heading" data-cy="duel-log-heading">Duel log</h2>
    </div>
    <span data-cy="duel-log-count">{entries.length}/2,000</span>
  </div>
  <p
    class="visually-hidden"
    aria-live="polite"
    data-cy="duel-log-latest-announcement"
  >
    {latestText}
  </p>
  {#if entries.length === 0}
    <p class="empty-copy" data-cy="duel-log-empty">
      Duel events will appear here.
    </p>
  {:else}
    <!-- svelte-ignore a11y_no_noninteractive_tabindex (focus enables keyboard scrolling) -->
    <div
      class="log-scroll"
      role="region"
      tabindex="0"
      aria-labelledby="event-log-heading"
      data-cy="duel-log-scroll"
      use:observeScroll
      onscroll={handleScroll}
    >
      <ol
        data-cy="duel-log-entries-list"
        bind:this={listEl}
        start={windowRange.startIndex + 1}
        style:padding-top={windowRange.paddingTop > 0
          ? `${windowRange.paddingTop}px`
          : undefined}
        style:padding-bottom={windowRange.paddingBottom > 0
          ? `${windowRange.paddingBottom}px`
          : undefined}
      >
        {#each visibleEntries as entry (entry.logSequence)}
          <li
            class:is-truncation={entry.kind === "truncated"}
            data-cy={`duel-log-entry-${entry.logSequence}`}
          >
            {entry.text}
          </li>
        {/each}
      </ol>
    </div>
  {/if}
</section>
