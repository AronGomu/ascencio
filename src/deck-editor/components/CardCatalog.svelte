<script lang="ts">
  import type { CardImageSource } from "../../cards/images/index.ts";
  import { createDeckLibraryImages } from "../cards/deck-library-images.ts";
  import { onDestroy, onMount } from "svelte";
  import {
    type AdvancedDeckCatalogFilters,
    catalogTypeOptions,
    EMPTY_CATALOG_FILTERS,
    type CatalogTypeTag,
    type DeckCatalogFilters,
    buildDeckCatalogIndex,
    filterQuickDeckCatalogIndex,
    type DeckBuilderCardView,
  } from "../../decks/catalog/index.ts";
  import {
    type PinnedDeckRuleset,
    quantityLimit,
    unlimitedCardOwnership,
    type CardOwnership,
  } from "../../decks/validation/index.ts";
  import { availableCopies } from "../catalog-availability.ts";
  import {
    INITIAL_RESULT_WINDOW,
    nextResultWindow,
    RESULT_WINDOW_CEILING,
  } from "../layout/result-window.ts";
  import { OverlayScrollbar } from "../../shared-svelte-ui/scrollbar/index.ts";
  import CardTile from "./CardTile.svelte";
  import type CatalogTypeInputComponent from "./CatalogTypeInput.svelte";
  import type {
    AdvancedSearchHost,
    AdvancedSearchSession,
  } from "../advanced-search-loader.ts";

  export let images: CardImageSource | null = null;
  let tileUrls: ReadonlyMap<string, string> = new Map();
  const tileImages = createDeckLibraryImages(
    (urls) => (tileUrls = urls),
    () => undefined,
  );
  onDestroy(() => tileImages.dispose());

  export let cards: readonly DeckBuilderCardView[];
  export let ruleset: PinnedDeckRuleset;
  /* What the context being edited owns. The list handed in is already narrowed
     to it; this is the second half of the same answer, the copy count, which
     only the add path can ask. Free play's is the default. */
  export let ownership: CardOwnership = unlimitedCardOwnership();
  export let selectedCode: number | null = null;
  export let copies: ReadonlyMap<number, number> = new Map();
  export let onselect: (card: DeckBuilderCardView) => void = () => undefined;
  export let ondragcard: (
    card: DeckBuilderCardView,
    event: DragEvent,
  ) => void = () => undefined;
  export let ondragcancel: () => void = () => undefined;
  /* `null` above the breakpoint, where a tile click only selects. */
  export let ontap: ((card: DeckBuilderCardView) => void) | null = null;
  export let ondoubleclick: ((card: DeckBuilderCardView) => void) | null = null;
  /* The catalog is a pane of its own below the breakpoint, so it fills the
     stage instead of reserving room for the two panels beside it. */
  export let filled = false;
  export let onhovercard: (card: DeckBuilderCardView) => void = () => undefined;
  export let onhoverend: () => void = () => undefined;
  export let oncontextadd: (card: DeckBuilderCardView) => void = () =>
    undefined;
  export let onnameinputmount: (element: HTMLInputElement) => void = () =>
    undefined;
  export let onadvancedchange: (open: boolean) => void = () => undefined;

  /* Without an observer nothing ever appends, so the window can only be what
     the first render mounts. Every result would be 14,551 tiles at once, which
     is the one unbounded render this component would otherwise have. Chromium
     always has an observer, so this is a ceiling for anything else. */
  const FALLBACK_RESULT_CAP = 200;

  let resultsScroller: HTMLElement | null = null;
  let nameInput: HTMLInputElement | null = null;
  let CatalogTypeInput: typeof CatalogTypeInputComponent | null = null;
  let typeInputUnavailable = false;
  let advancedFilters: AdvancedDeckCatalogFilters | null = null;
  let filters: DeckCatalogFilters = EMPTY_CATALOG_FILTERS;
  let advancedError = false;
  let results: readonly DeckBuilderCardView[] = [];
  let visibleCount = INITIAL_RESULT_WINDOW;
  let sentinel: HTMLElement | null = null;
  let observer: IntersectionObserver | null = null;
  let observerSupported = typeof IntersectionObserver === "function";

  const advancedHost: AdvancedSearchHost = {
    disposed: false,
    generation: 0,
    session: null,
    read: () => ({
      cards,
      filters: { ...filters, advanced: advancedFilters },
      resultCount: results.length,
    }),
    onchange: (next) => {
      filters = { name: next.name, types: next.types };
      advancedFilters = next.advanced;
      resetResultWindow();
    },
    reset: resetFilters,
    onopenchange: (open) => onadvancedchange(open),
  };
  void import("./CatalogTypeInput.svelte").then(
    ({ default: component }) => {
      if (!advancedHost.disposed) CatalogTypeInput = component;
    },
    () => {
      if (!advancedHost.disposed) typeInputUnavailable = true;
    },
  );

  // eslint-disable-next-line svelte/prefer-svelte-reactivity -- non-reactive snapshot updated synchronously with exhaustedKey
  const exhaustedCodes = new Set<number>();

  const catalogCache: {
    cards: readonly DeckBuilderCardView[] | null;
    typeOptions: readonly CatalogTypeTag[];
    index: ReturnType<typeof buildDeckCatalogIndex> | null;
  } = {
    cards: null,
    typeOptions: [],
    index: null,
  };

  const filterCache: {
    index: ReturnType<typeof buildDeckCatalogIndex> | null;
    filters: DeckCatalogFilters | null;
    advancedFilters: AdvancedDeckCatalogFilters | null;
    ruleset: PinnedDeckRuleset | null;
    ownership: CardOwnership | null;
    exhaustedKey: string | null;
    session: AdvancedSearchSession | null;
  } = {
    index: null,
    filters: null,
    advancedFilters: null,
    ruleset: null,
    ownership: null,
    exhaustedKey: null,
    session: null,
  };

  const imageSyncCache: {
    images: CardImageSource | null;
    visible: readonly DeckBuilderCardView[] | null;
  } = {
    images: null,
    visible: null,
  };

  let typeOptions: readonly CatalogTypeTag[] = [];
  let index: ReturnType<typeof buildDeckCatalogIndex> = buildDeckCatalogIndex(
    [],
  );

  function computeExhaustedKey(
    currentCopies: ReadonlyMap<number, number>,
    currentOwnership: CardOwnership,
    currentRuleset: PinnedDeckRuleset,
  ): string {
    if (currentCopies.size === 0) {
      if (exhaustedCodes.size > 0) exhaustedCodes.clear();
      return "";
    }
    let list: number[] | null = null;
    for (const [code, count] of currentCopies) {
      if (count <= 0) continue;
      const limit = quantityLimit(currentRuleset, code);
      if (limit <= 0) continue;
      if (availableCopies(code, currentOwnership, limit, count) <= 0) {
        if (list === null) list = [code];
        else list.push(code);
      }
    }
    if (list === null) {
      if (exhaustedCodes.size > 0) exhaustedCodes.clear();
      return "";
    }
    if (list.length > 1) list.sort((a, b) => a - b);
    exhaustedCodes.clear();
    for (let i = 0; i < list.length; i++) exhaustedCodes.add(list[i]!);
    return list.join(",");
  }

  function makeIsAvailable(
    currentRuleset: PinnedDeckRuleset,
    currentOwnership: CardOwnership,
    currentAdvanced: AdvancedDeckCatalogFilters | null,
    exhausted: ReadonlySet<number>,
  ): (card: DeckBuilderCardView) => boolean {
    const restriction = currentAdvanced?.restriction ?? null;
    if (
      restriction === null &&
      currentOwnership.isUnlimited &&
      currentRuleset.quantityByCode.size === 0 &&
      exhausted.size === 0
    ) {
      return () => true;
    }
    if (restriction === null && currentOwnership.isUnlimited) {
      return (card) =>
        quantityLimit(currentRuleset, card.code) > 0 &&
        !exhausted.has(card.code);
    }
    return (card) => {
      const limit = quantityLimit(currentRuleset, card.code);
      if (restriction !== null && limit !== restriction) return false;
      if (limit <= 0 || exhausted.has(card.code)) return false;
      return (
        currentOwnership.isUnlimited ||
        currentOwnership.ownedCount(card.code) > 0
      );
    };
  }

  /* Svelte legacy reactivity treats identical object/array prop references as
     dirty via `safe_not_equal`, so guard expensive 14.5k-card derivations by
     strict reference identity. */
  $: if (cards !== catalogCache.cards) {
    catalogCache.cards = cards;
    catalogCache.typeOptions = catalogTypeOptions(cards);
    catalogCache.index = buildDeckCatalogIndex(cards);
    typeOptions = catalogCache.typeOptions;
    index = catalogCache.index;
  }
  $: exhaustedKey = computeExhaustedKey(copies, ownership, ruleset);
  $: {
    const session = advancedHost.session;
    if (
      index !== filterCache.index ||
      filters !== filterCache.filters ||
      advancedFilters !== filterCache.advancedFilters ||
      ruleset !== filterCache.ruleset ||
      ownership !== filterCache.ownership ||
      exhaustedKey !== filterCache.exhaustedKey ||
      session !== filterCache.session
    ) {
      filterCache.index = index;
      filterCache.filters = filters;
      filterCache.advancedFilters = advancedFilters;
      filterCache.ruleset = ruleset;
      filterCache.ownership = ownership;
      filterCache.exhaustedKey = exhaustedKey;
      filterCache.session = session;
      const available = makeIsAvailable(
        ruleset,
        ownership,
        advancedFilters,
        exhaustedCodes,
      );
      const query =
        advancedFilters === null
          ? null
          : { ...filters, advanced: advancedFilters };
      results =
        query === null
          ? filterQuickDeckCatalogIndex(index, filters, available)
          : session!.filter(index, query, available);
      if (query !== null) session!.setResultCount(results.length);
    }
  }
  $: visible = observerSupported
    ? results.slice(0, visibleCount)
    : results.slice(0, FALLBACK_RESULT_CAP);
  $: if (
    images !== imageSyncCache.images ||
    visible !== imageSyncCache.visible
  ) {
    imageSyncCache.images = images;
    imageSyncCache.visible = visible;
    tileImages.synchronize(
      images,
      visible.map(({ code }) => code),
      [],
    );
  }
  $: fallbackTruncated =
    !observerSupported && results.length > FALLBACK_RESULT_CAP;
  $: ceilingTruncated =
    observerSupported &&
    visibleCount >= RESULT_WINDOW_CEILING &&
    results.length > RESULT_WINDOW_CEILING;
  /* `filled` gives the catalog the whole stage, and with it `overflow-y:
     visible` on `.results`: the region grows to its content and an ancestor
     scrolls instead. An observer rooted on a box that never clips watches a
     sentinel that never leaves it, so the callback stops arriving. Measured in
     Chromium at 390x844: the window burst to 543 tiles with no gesture, then
     stalled at 599 of 14,551 across six scrolls to the bottom. The viewport is
     the root that still moves in that layout. */
  function observeSentinel(
    element: HTMLElement | null,
    scroller: HTMLElement | null,
    viewportRooted: boolean,
  ): void {
    observer?.disconnect();
    observer = null;
    if (!element) return;
    if (!viewportRooted && !scroller) return;
    observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) {
          visibleCount = nextResultWindow(visibleCount, results.length);
        }
      },
      { root: viewportRooted ? null : scroller, rootMargin: "200px" },
    );
    observer.observe(element);
  }

  $: observeSentinel(sentinel, resultsScroller, filled);

  onMount(() => {
    if (nameInput !== null) onnameinputmount(nameInput);
  });

  onDestroy(() => {
    Reflect.set(advancedHost, "disposed", true);
    advancedHost.session?.destroy();
    observer?.disconnect();
  });

  function setFilter<Key extends "name" | "types">(
    key: Key,
    value: DeckCatalogFilters[Key],
  ): void {
    filters = { ...filters, [key]: value };
    resetResultWindow();
  }

  function resetResultWindow(): void {
    visibleCount = INITIAL_RESULT_WINDOW;
  }

  function openAdvancedSearch(): void {
    void import("../advanced-search-loader.ts")
      .then(({ openAdvancedSearch }) => openAdvancedSearch(advancedHost))
      .catch(() => (advancedError = true));
  }

  function resetFilters(): void {
    filters = EMPTY_CATALOG_FILTERS;
    if (advancedHost.session !== null)
      advancedFilters = advancedHost.session.emptyFilters;
    resetResultWindow();
  }
</script>

<section
  class="catalog ui-glass-panel ui-chamfer"
  class:filled
  aria-label="Card catalog"
  data-cy="deck-catalog"
>
  <header data-cy="deck-catalog-header">
    <span class="panel-title" data-cy="deck-catalog-result-count"
      >{results.length} results</span
    >
    <button
      type="button"
      disabled={advancedError}
      data-cy="deck-catalog-advanced-search"
      onclick={openAdvancedSearch}
      >{advancedError
        ? "Advanced search unavailable"
        : "Advanced Search"}</button
    >
  </header>

  <div class="name-field" data-cy="deck-catalog-name-field">
    <input
      type="search"
      value={filters.name}
      aria-label="Name"
      placeholder="Name"
      data-cy="deck-catalog-name-input"
      bind:this={nameInput}
      oninput={(event) => setFilter("name", event.currentTarget.value)}
    />
  </div>

  <div class="filters" data-cy="deck-catalog-filters">
    {#if CatalogTypeInput !== null}
      <CatalogTypeInput
        options={typeOptions}
        value={filters.types}
        onchange={(types) => setFilter("types", types)}
      />
    {:else if typeInputUnavailable}
      <p role="status" data-cy="deck-catalog-types-unavailable">
        Types unavailable.
      </p>
    {/if}
  </div>

  {#if filters.name || filters.types.length > 0}
    <div class="filter-summary" data-cy="deck-catalog-filter-summary">
      <span data-cy="deck-catalog-filter-summary-label">Filters active</span>
      <button
        type="button"
        class="secondary small"
        data-cy="deck-catalog-clear-all"
        onclick={resetFilters}>Clear all</button
      >
    </div>
  {/if}

  {#if results.length === 0}
    <div class="empty-state" data-cy="deck-catalog-empty">
      <h3 data-cy="deck-catalog-empty-heading">No matching cards</h3>
      <p data-cy="deck-catalog-empty-message">
        Clear filters or try another card name.
      </p>
      <button
        type="button"
        data-cy="deck-catalog-clear-filters"
        onclick={resetFilters}>Clear filters</button
      >
    </div>
  {:else}
    {#if fallbackTruncated}
      <p class="fallback-notice" data-cy="deck-catalog-fallback-notice">
        Showing the first {FALLBACK_RESULT_CAP} of {results.length} cards. Narrow
        the filters to reach the rest.
      </p>
    {/if}
    {#if ceilingTruncated}
      <p class="ceiling-notice" data-cy="deck-catalog-ceiling-notice">
        {RESULT_WINDOW_CEILING}/{results.length} shown. Filter more.
      </p>
    {/if}
    <div class="results-region" data-cy="deck-catalog-results-region">
      <div
        class="results"
        role="region"
        aria-label="Card catalog results"
        data-cy="deck-catalog-results"
        onmouseleave={() => onhoverend()}
        bind:this={resultsScroller}
      >
        {#each visible as card (card.code)}
          <CardTile
            {card}
            imageUrl={images === null
              ? card.imageUrl
              : (tileUrls.get(`${card.code}:cropped`) ?? null)}
            code={card.code}
            limit={quantityLimit(ruleset, card.code)}
            currentCopies={copies.get(card.code) ?? 0}
            selected={selectedCode === card.code}
            dataCyPrefix="catalog"
            dataCyId={card.code}
            onselect={() => onselect(card)}
            ontap={ontap === null ? null : () => ontap(card)}
            ondoubleclick={ondoubleclick === null
              ? null
              : () => ondoubleclick(card)}
            ondragcard={(event) => ondragcard(card, event)}
            {ondragcancel}
            onhover={() => onhovercard(card)}
            oncontext={() => oncontextadd(card)}
          />
        {/each}
        {#if observerSupported && visibleCount < results.length && visibleCount < RESULT_WINDOW_CEILING}
          <div
            class="sentinel"
            aria-hidden="true"
            data-cy="deck-catalog-results-sentinel"
            bind:this={sentinel}
          ></div>
        {/if}
      </div>
      <OverlayScrollbar
        axis="vertical"
        scrollElement={resultsScroller}
        contentSizeKey={`${results.length}:${visibleCount}`}
        dataCyPrefix="deck-catalog-results"
      />
    </div>
  {/if}
</section>

<style>
  .catalog {
    display: flex;
    flex-direction: column;
    min-width: 0;
    height: 100%;
    min-height: 0;
    overflow: hidden;
    padding: 1rem;
  }

  .catalog.filled {
    height: auto;
    overflow: visible;
  }

  header,
  .filter-summary {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 0.75rem;
  }

  h3,
  p {
    margin: 0;
  }

  .panel-title {
    color: var(--accent);
    font-family: var(--font-display);
    font-weight: 400;
    letter-spacing: var(--ls-display);
    text-transform: uppercase;
  }

  .name-field {
    margin-top: 0.5rem;
  }

  input {
    width: 100%;
    min-height: 2.5rem;
    padding: 0.5rem 0.65rem;
    color: var(--text);
    border: 1px solid var(--border);
    border-radius: 0.5rem;
    background: var(--surface-chain);
  }

  .filters {
    margin-top: 0.4rem;
  }

  .filter-summary {
    margin-block: 0.65rem;
  }

  .small {
    min-height: 2rem;
    padding: 0.3rem 0.55rem;
  }

  .results-region {
    position: relative;
    flex: 1 1 auto;
    min-height: 0;
    margin-top: var(--space-3);
  }

  .results {
    display: grid;
    grid-template-columns: repeat(3, minmax(0, 1fr));
    /* A tile's height comes from its `aspect-ratio`, which an `auto` row does
       not see: the row sizes itself to the card name alone (~22 px) and every
       tile then overflows into the rows below it, so the last row painted wins
       the click. Invisible while a search returned one row; the whole database
       returns thirteen. `max-content` sizes the row to the tile it holds. */
    grid-auto-rows: max-content;
    gap: 0.55rem;
    height: 100%;
    overflow-y: auto;
    padding: 0.2rem 0.35rem 0.5rem 0.1rem;
    scrollbar-width: none;
  }

  .results::-webkit-scrollbar {
    display: none;
  }

  .filled .results-region {
    flex: none;
  }

  .filled .results {
    grid-template-columns: repeat(auto-fill, minmax(5.5rem, 1fr));
    overflow-y: visible;
  }

  .sentinel {
    grid-column: 1 / -1;
    height: 1px;
  }

  .fallback-notice,
  .ceiling-notice {
    margin: 0 0 0.5rem;
    color: var(--muted);
  }

  .empty-state {
    margin-top: 1rem;
    padding: 1.5rem 0.75rem;
    text-align: center;
  }

  .empty-state p {
    margin: 0.4rem 0 1rem;
    color: var(--muted);
  }
</style>
