<script lang="ts">
  import { getContext, onDestroy, tick } from "svelte";
  import { handleModalKeydown } from "../focus-trap.ts";
  import {
    DeckSelectScreen,
    type DeckTileModel,
    type DecklistRow,
    type DecklistView,
  } from "../../deck-select/index.ts";
  import type { DeckBuilderCardView } from "../../decks/catalog/index.ts";
  import { CARD_FRAME_COLORS, cardFrameOf } from "../../cards/index.ts";
  import {
    croppedCardImageUrl,
    deckCoverCardCode,
  } from "../cards/deck-cover.ts";
  import type { CardImageSource } from "../../cards/images/index.ts";
  import { createDeckLibraryImages } from "../cards/deck-library-images.ts";
  import type { DeckId, DeckRecord } from "../../decks/contracts/index.ts";
  import { MAXIMUM_DECK_NAME_LENGTH } from "../../decks/editing/index.ts";
  import { deckLibraryTiles } from "./deck-library-tiles.ts";
  import { TOAST_CONTEXT_KEY, type ToastPublisher } from "../../shell/index.ts";

  export let decks: readonly DeckRecord[];
  /** Every card this build packages, for the tile covers and for naming the
      cards in the docked decklist. Defaulted so a harness that mounts the
      library alone still renders it, art or no art. */
  export let catalog: ReadonlyMap<number, DeckBuilderCardView> = new Map();
  export let images: CardImageSource | null = null;
  export let message: string | null = null;
  export let oncreate: (name: string) => unknown | Promise<unknown>;
  export let onopen: (id: DeckId) => unknown | Promise<unknown>;
  export let onimport: () => void;
  /** Consulting the cards this context owns. Reported rather than linked, like
      every other navigation the editor offers: the collection is two routes
      over one screen and only the host knows which world this library is
      bound to. */
  export let oncollection: () => void = () => undefined;
  /** Leaving the library, reported for the same reason. */
  export let onback: () => void = () => undefined;
  /** Which tile wears the badge; the controller owns the value, not the click. */
  export let defaultDeckId: DeckId | null = null;
  /* The three deck operations the grid's kebab and the screen's footer both
     reach. The screen owns the menu and the dialogs; performing the operation
     is the host's, so each one arrives here as a decision already confirmed. */
  export let onrename: (id: DeckId, name: string) => void = () => undefined;
  export let onduplicate: (id: DeckId) => void = () => undefined;
  export let ondelete: (id: DeckId, revision: number) => void = () => undefined;
  export let onsetdefault: (id: DeckId) => void = () => undefined;

  /* Which deck the grid is focused on. Focus only: the library fills no seat,
     so this decides the teal halo, the docked decklist and which deck the
     footer's Delete/Rename/Duplicate act on, and nothing else. */
  let selectedKey: string | null = null;
  let creating = false;
  let createName = "";
  let dialogHeading: HTMLHeadingElement;
  let dialogInput: HTMLInputElement;
  let dialogOpener: HTMLElement | null = null;
  let dialogBusy = false;
  let toastedMessage: string | null = null;
  const toasts = getContext<ToastPublisher | undefined>(TOAST_CONTEXT_KEY);
  let imageUrls: ReadonlyMap<string, string> = new Map();
  const libraryImages = createDeckLibraryImages(
    (urls) => (imageUrls = urls),
    (error) =>
      toasts?.show({
        message: `Card image is unavailable: ${error instanceof Error ? error.message : String(error)}`,
        tone: "warning",
      }),
  );
  onDestroy(() => libraryImages.dispose());
  function uniqueSelectedCodes(
    deck: DeckRecord | undefined,
    cards: ReadonlyMap<number, DeckBuilderCardView>,
  ): readonly number[] {
    if (deck === undefined) return [];
    // eslint-disable-next-line svelte/prefer-svelte-reactivity -- local temporary dedup set
    const seen = new Set<number>();
    const codes: number[] = [];
    for (const list of [deck.main, deck.extra, deck.side]) {
      for (let i = 0; i < list.length; i++) {
        const code = list[i]!;
        if (!seen.has(code) && cards.has(code)) {
          seen.add(code);
          codes.push(code);
        }
      }
    }
    return codes;
  }

  function selectedImageSignature(
    codes: readonly number[],
    source: CardImageSource | null,
    urls: ReadonlyMap<string, string>,
    variant: "cropped" | "full",
  ): string {
    if (source === null || codes.length === 0) return "";
    let signature = "";
    for (let i = 0; i < codes.length; i++) {
      const code = codes[i]!;
      const url = urls.get(`${code}:${variant}`);
      if (url !== undefined) signature += `${code}=${url}\n`;
    }
    return signature;
  }

  const tileCache: {
    base: readonly DeckTileModel[];
    source: CardImageSource | null;
    tiles: readonly DeckTileModel[];
  } = {
    base: [],
    source: null,
    tiles: [],
  };

  function applyCoverImages(
    base: readonly DeckTileModel[],
    coverKeys: readonly (string | null)[],
    source: CardImageSource | null,
    urls: ReadonlyMap<string, string>,
  ): readonly DeckTileModel[] {
    if (source === null) {
      tileCache.base = base;
      tileCache.source = null;
      tileCache.tiles = base;
      return base;
    }
    const canReuse =
      base === tileCache.base &&
      source === tileCache.source &&
      tileCache.tiles.length === base.length;
    let changed = !canReuse;
    const next = new Array<DeckTileModel>(base.length);
    for (let i = 0; i < base.length; i++) {
      const coverKey = coverKeys[i]!;
      const url = coverKey === null ? null : (urls.get(coverKey) ?? null);
      if (canReuse && tileCache.tiles[i]!.coverImageUrl === url) {
        next[i] = tileCache.tiles[i]!;
      } else {
        changed = true;
        next[i] = { ...base[i]!, coverImageUrl: url };
      }
    }
    tileCache.base = base;
    tileCache.source = source;
    if (!changed) return tileCache.tiles;
    tileCache.tiles = next;
    return next;
  }

  $: coverCodes = decks
    .map(deckCoverCardCode)
    .filter((code): code is number => code !== null && catalog.has(code));
  $: tileCoverKeys = decks.map((deck) => {
    const code = deckCoverCardCode(deck);
    return code === null ? null : `${code}:cropped`;
  });
  $: selectedDeck = decks.find((deck) => deck.id === selectedKey);
  $: selectedCodes = uniqueSelectedCodes(selectedDeck, catalog);
  $: libraryImages.synchronize(images, coverCodes, selectedCodes);

  $: if (message !== null && message !== toastedMessage) {
    // eslint-disable-next-line no-useless-assignment -- retained across reactive runs
    toastedMessage = message;
    toasts?.show({ message, tone: "warning" });
  } else if (message === null) {
    // eslint-disable-next-line no-useless-assignment -- retained across reactive runs
    toastedMessage = null;
  }
  $: createNameDuplicate = decks.some(
    (deck) =>
      createName.trim().length > 0 &&
      deck.name.toLocaleLowerCase() === createName.trim().toLocaleLowerCase(),
  );
  $: baseTiles = deckLibraryTiles(decks, catalog, { defaultDeckId });
  $: tiles = applyCoverImages(baseTiles, tileCoverKeys, images, imageUrls);

  /* The screen names a deck by the key it was given, which is the deck's id;
     the record behind it carries the revision a delete has to quote. */
  function forRecord(key: string, use: (deck: DeckRecord) => void): void {
    const deck = decks.find((candidate) => candidate.id === key);
    if (deck !== undefined) use(deck);
  }

  function rowOf(
    cards: ReadonlyMap<number, DeckBuilderCardView>,
    code: number,
    source: CardImageSource | null,
    urls: ReadonlyMap<string, string>,
  ): DecklistRow {
    const card = cards.get(code);
    return {
      code,
      name: card?.name ?? `Missing card ${code}`,
      frameColor: CARD_FRAME_COLORS[cardFrameOf(card?.rawType ?? 0)],
      imageUrl:
        source === null
          ? croppedCardImageUrl(card?.imageUrl ?? null)
          : (urls.get(`${code}:cropped`) ?? null),
    };
  }

  /* The decks are already in memory — they are the ones the library is
     rendering — so the promise the screen asks for is a resolved one.

     Both the pool, catalog, image source, and the selected deck's cropped
     image signature are arguments rather than unrelated cover URLs, so the
     reactive statement below hands over a new resolver only when deck data or
     the focused deck's own row art changes — never when unrelated cover tiles
     finish loading. */
  function decklistResolver(
    pool: readonly DeckRecord[],
    cards: ReadonlyMap<number, DeckBuilderCardView>,
    source: CardImageSource | null,
    _selectedArtSignature: string,
  ): (key: string) => Promise<DecklistView | null> {
    void _selectedArtSignature;
    return (key) => {
      const deck = pool.find((candidate) => candidate.id === key);
      const urls = imageUrls;
      return Promise.resolve(
        deck === undefined
          ? null
          : {
              main: deck.main.map((code) => rowOf(cards, code, source, urls)),
              extra: deck.extra.map((code) => rowOf(cards, code, source, urls)),
              side: deck.side.map((code) => rowOf(cards, code, source, urls)),
            },
      );
    };
  }

  $: selectedCroppedSignature = selectedImageSignature(
    selectedCodes,
    images,
    imageUrls,
    "cropped",
  );
  $: selectedFullSignature = selectedImageSignature(
    selectedCodes,
    images,
    imageUrls,
    "full",
  );
  $: decklistFor = decklistResolver(
    decks,
    catalog,
    images,
    selectedCroppedSignature,
  );
  $: cardImageFor = imageResolver(images, catalog, selectedFullSignature);

  function imageResolver(
    source: CardImageSource | null,
    cards: ReadonlyMap<number, DeckBuilderCardView>,
    _selectedFullArtSignature: string,
  ): (code: number) => string | null {
    void _selectedFullArtSignature;
    return (code) =>
      source === null
        ? (cards.get(code)?.imageUrl ?? null)
        : (imageUrls.get(`${code}:full`) ?? null);
  }

  function openCreateDialog(): void {
    creating = true;
    createName = "";
    void focusDialog();
  }

  async function focusDialog(): Promise<void> {
    dialogOpener = document.activeElement as HTMLElement | null;
    await tick();
    if (creating) dialogInput?.focus();
    else dialogHeading?.focus();
  }

  async function submitCreate(): Promise<void> {
    if (dialogBusy || createName.trim().length === 0) return;
    dialogBusy = true;
    try {
      await oncreate(createName);
      await closeDialog(() => (creating = false));
    } finally {
      dialogBusy = false;
    }
  }

  async function closeDialog(close: () => void): Promise<void> {
    close();
    await tick();
    dialogOpener?.focus();
    dialogOpener = null;
  }
</script>

<section class="library ui-glass-panel ui-chamfer" data-cy="deck-library">
  {#if message && toasts === undefined}<p
      class="message"
      role="status"
      data-cy="deck-library-message"
    >
      {message}
    </p>{/if}

  <!-- What the shared screen has no place for: this library is also the way in
       to the collection and to YDK import. The filter and the sort moved into
       the screen's own tools row, and creating a deck into its footer. -->
  <div class="tools" data-cy="deck-library-tools">
    <button
      type="button"
      class="secondary"
      data-cy="deck-library-collection"
      onclick={oncollection}>Collection</button
    >
    <button
      type="button"
      class="secondary"
      data-cy="deck-library-import"
      onclick={onimport}>Import Deck</button
    >
  </div>

  {#if decks.length === 0}
    <div class="empty" data-cy="deck-library-empty">
      <h2 data-cy="deck-library-empty-heading">No local decks</h2>
      <p data-cy="deck-library-empty-message">
        Create a blank deck or import YDK text.
      </p>
      <button
        type="button"
        data-cy="deck-library-empty-create"
        onclick={openCreateDialog}>Create blank deck</button
      >
    </div>
  {:else}
    <!-- The screen sizes itself against its box, so it is given one rather
         than being left to the flow: only the deck grid inside it scrolls. -->
    <div class="screen-slot" data-cy="deck-library-screen">
      <DeckSelectScreen
        mode="library"
        eyebrow="Deck builder"
        title="Deck library"
        {tiles}
        {selectedKey}
        {decklistFor}
        {cardImageFor}
        {onback}
        oncreate={openCreateDialog}
        onselect={(key) => (selectedKey = key)}
        onsetdefault={(key) => forRecord(key, (deck) => onsetdefault(deck.id))}
        onopen={(key) => forRecord(key, (deck) => onopen(deck.id))}
        onrename={(key, name) =>
          forRecord(key, (deck) => onrename(deck.id, name))}
        onduplicate={(key) => forRecord(key, (deck) => onduplicate(deck.id))}
        ondelete={(key) =>
          forRecord(key, (deck) => ondelete(deck.id, deck.revision))}
      />
    </div>
  {/if}
</section>

{#if creating}
  <div
    class="dialog"
    role="dialog"
    tabindex="-1"
    aria-modal="true"
    aria-labelledby="create-heading"
    data-cy="deck-library-create-dialog"
    onkeydown={(event) => {
      /* The screen behind this dialog listens for its shortcuts on the window,
         where Enter opens the focused deck. While a modal is up the keyboard
         is the modal's. */
      event.stopPropagation();
      handleModalKeydown(
        event,
        () => void closeDialog(() => (creating = false)),
      );
    }}
  >
    <h2
      id="create-heading"
      tabindex="-1"
      data-cy="deck-library-create-heading"
      bind:this={dialogHeading}
    >
      Create blank deck
    </h2>
    <form
      aria-busy={dialogBusy}
      data-cy="deck-library-create-form"
      onsubmit={(event) => {
        event.preventDefault();
        void submitCreate();
      }}
    >
      <label data-cy="deck-library-create-name-field"
        ><span data-cy="deck-library-create-name-label">Deck name</span><input
          data-cy="deck-library-create-name-input"
          bind:this={dialogInput}
          bind:value={createName}
          maxlength={MAXIMUM_DECK_NAME_LENGTH}
        /></label
      >
      {#if createNameDuplicate}
        <p
          class="name-warning"
          role="status"
          data-cy="deck-library-create-duplicate-name"
        >
          Another deck already uses this name. IDs remain independent.
        </p>
      {/if}
      <div class="actions" data-cy="deck-library-create-actions">
        <small data-cy="deck-library-create-hint"
          >Enter to create · Esc to cancel</small
        >
        <button
          type="button"
          class="secondary"
          disabled={dialogBusy}
          data-cy="deck-library-create-cancel"
          onclick={() => void closeDialog(() => (creating = false))}
          >Cancel</button
        >
        <button
          type="submit"
          disabled={dialogBusy || createName.trim().length === 0}
          data-cy="deck-library-create-submit"
          >{dialogBusy ? "Creating…" : "Create"}</button
        >
      </div>
    </form>
  </div>
{/if}

<style>
  /* Free play has no context row, so the library owns the full stage. The
     story banner's parent rule subtracts its fixed height when present. */
  .library {
    display: flex;
    width: 100%;
    height: var(--stage-h, 100svh);
    flex-direction: column;
    gap: var(--space-3);
    padding: var(--space-3);
  }

  /* The screen is `height: 100%` against whatever box it is given, and this is
     the box: everything the library keeps above it takes its own height first. */
  .screen-slot {
    display: grid;
    min-height: 0;
    flex: 1 1 auto;
  }

  .tools,
  .actions {
    display: flex;
    align-items: center;
    gap: var(--space-2);
    flex-wrap: wrap;
  }

  .actions {
    justify-content: space-between;
  }

  .tools button {
    min-height: 2.5rem;
  }

  h2,
  p {
    margin-top: 0;
  }

  label {
    display: grid;
    gap: 0.3rem;
  }

  label span {
    color: var(--muted);
  }

  input {
    min-height: 2.5rem;
    padding: 0.5rem 0.65rem;
    color: var(--text);
    border: 1px solid var(--border);
    border-radius: 0.5rem;
    background: var(--surface-chain);
  }

  .empty,
  .message {
    padding: 1.5rem;
    border: 1px solid var(--border);
    border-radius: 0.7rem;
    background: var(--surface);
    text-align: center;
  }

  .dialog {
    position: fixed;
    z-index: 30;
    inset: 50% auto auto 50%;
    width: min(30rem, calc(100vw - 3rem));
    padding: 1rem;
    transform: translate(-50%, -50%);
    border: 1px solid var(--border);
    border-radius: 0.8rem;
    background: var(--surface);
    box-shadow: 0 1.5rem 5rem color-mix(in srgb, var(--shadow) 55%, transparent);
  }

  .dialog label {
    margin-bottom: 1rem;
  }

  .dialog input {
    width: 100%;
  }

  .name-warning {
    color: var(--warning);
    font-size: 0.8rem;
  }
</style>
