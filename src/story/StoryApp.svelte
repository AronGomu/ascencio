<script lang="ts">
  import { resolveSavedBeat } from "./model/restore-module-story.ts";
  import { DEFAULT_CHAPTER_MODULE } from "../modules/index.ts";
  import {
    recordCampaignProgress,
    campaignProgress,
  } from "./saves/campaign-progress.ts";
  import { afterUpdate, getContext, onDestroy, onMount } from "svelte";
  import type { Cards } from "../cards/index.ts";
  import type {
    StoryDocument,
    StoryRelease,
    StoryMedia,
    StoryMediaLease,
    StorySet,
  } from "./ports/story-release.ts";
  import { storySession } from "./ports/story-session.ts";
  import type {
    GenerationSaveRepository,
    StoryBinding,
    StorySaveReadResult,
    StorySaveWriteResult,
    StorySlotKey,
  } from "./saves/generation-contracts.ts";
  import type { CardImageSource } from "../cards/images/index.ts";
  import {
    createInitialStoryState,
    mapReturnScreen,
    storyScreenLabel,
    transitionStoryScreen,
    type ChoiceId,
    type LocationId,
    type StoryScreen,
    type StoryState,
  } from "./model/story-state.ts";
  import { reduceStory } from "./model/story-reducer.ts";
  import {
    playbackDelayMs,
    playbackHalt,
    playbackNotice,
    type PlaybackMode,
  } from "./playback/story-playback.ts";
  import { createStoryPlaybackSettingsStore } from "./playback/story-playback-settings-store.ts";
  import { withBeatRead } from "./playback/story-read-log.ts";
  import type {
    AsyncPreferencePort,
    StorageFailure,
    StoryReadLogPort,
  } from "../storage/index.ts";
  import {
    DEFAULT_STORY_PLAYBACK_SETTINGS,
    type StoryPlaybackSettings,
  } from "./playback/index.ts";
  import {
    ENCOUNTER_LABELS,
    restoreStoryState,
    storyBattleResult,
    type StoryDuelResolution,
    type StoryEncounterRequest,
    type StoryHandoffOutcome,
  } from "./handoff/story-handoff.ts";
  import HistoryOverlay from "./overlays/HistoryOverlay.svelte";
  import LoadOverlay from "./overlays/LoadOverlay.svelte";
  import PauseOverlay from "./overlays/PauseOverlay.svelte";
  import SaveLoadOverlay from "./overlays/SaveLoadOverlay.svelte";
  import { TOAST_CONTEXT_KEY, type ToastPublisher } from "../shell/index.ts";
  import SettingsOverlay from "./overlays/SettingsOverlay.svelte";
  import StoryTopBar from "./components/StoryTopBar.svelte";
  import BattleHandoffScreen from "./screens/BattleHandoffScreen.svelte";
  import IllustratedMapScreen from "./screens/IllustratedMapScreen.svelte";
  import LoadScreen from "./screens/LoadScreen.svelte";
  import NarrativeScreen from "./screens/NarrativeScreen.svelte";
  import OutcomeScreen from "./screens/OutcomeScreen.svelte";
  import PreBattleScreen from "./screens/PreBattleScreen.svelte";
  import RewardScreen from "./screens/RewardScreen.svelte";
  /* The shop's screens are not imported here: they are a chunk of their own,
     loaded when the player walks in. `./shop/shop-screens.ts` records what
     that buys. Its data modules stay static — this screen reads them itself,
     and they are a fraction of the size. */
  import {
    contentsOf,
    installedShopSetData,
    isSetReleased,
    resolveCardRarity,
    shopNameByCode as resolveShopNameByCode,
    shopProductById,
    shopSetById,
    type ShopSetData,
    type ShopSetEntry,
  } from "./shop/data/shop-set-data.ts";
  import { openablePicks, openBoosters } from "./shop/data/pack-generator.ts";
  import { singlePriceDp, SELL_PRICE_DP } from "./shop/data/shop-pricing.ts";
  import { cardsDeckCatalog } from "../decks/catalog/index.ts";
  import { catalogByCode } from "../decks/validation/index.ts";
  import type { DeckBuilderCardView } from "../decks/catalog/index.ts";
  import { encounterDeck } from "./decks/encounter-deck.ts";
  import { buildInstalledStarterGrant } from "./decks/starter-grant.ts";
  import { preBattleDeckOptions } from "./decks/pre-battle-decks.ts";
  import {
    STORY_SLOT_KEYS,
    storyChapterLabel,
  } from "./saves/story-save-contracts.ts";
  /* Scoped to `.story-app`, so it travels with the component instead of
     leaking into the duel and deck editor the shell mounts beside it. */
  import "./styles.css";

  type Overlay = "history" | "settings" | "pause" | "save" | "load" | null;

  export let release: StoryRelease;
  export let cards: Cards;
  // Shell owns lifecycle lease; injected repository always addresses its generation.
  export let saves: GenerationSaveRepository;
  export let media: StoryMedia | null = null;
  const { chapter, binding: initialBinding } = storySession(release);
  export let resumeStory: StoryBinding | null = null;
  let binding: StoryBinding = resumeStory ?? initialBinding;
  $: activeChapter =
    release.chapters.find((chapter) => chapter.id === binding.chapterId) ??
    chapter;
  $: document = activeChapter.document!;
  $: chapterModule = activeChapter.module ?? DEFAULT_CHAPTER_MODULE;
  let manualBinding: StoryBinding | null = null;
  let autosaveBinding: StoryBinding | null = null;
  export let initialStorageError: string | null = null;
  export let initialAutosaveRevision = 0;
  export let onautosaverevision: (revision: number) => void = () => undefined;
  let autosaveRevision = initialAutosaveRevision;
  export let ruleset: import("../decks/validation/index.ts").PinnedDeckRuleset;
  export let imageSource: CardImageSource | null = null;
  export let playbackSettingsPort: AsyncPreferencePort<StoryPlaybackSettings> | null =
    null;
  export let initialPlaybackSettings: StoryPlaybackSettings =
    DEFAULT_STORY_PLAYBACK_SETTINGS;
  export let readLogPort: StoryReadLogPort | null = null;
  export let initialReadLog: ReadonlySet<string> = new Set();

  /* The duel handoff, in three props. The story asks for an encounter and is
     told whether it started; it is unmounted while the duel runs, so what
     comes back arrives as the checkpointed state plus one resolution. */
  export let onencounter: (
    request: StoryEncounterRequest,
  ) => Promise<StoryHandoffOutcome> = () =>
    Promise.resolve("checkpoint-failed" as const);
  export let resumeState: StoryState | null = null;
  export let resolution: StoryDuelResolution | null = null;
  /* Told once the handback has been adopted, so a later remount of this
     domain does not replay an outcome the player already read. */
  export let onhandled: () => void = () => undefined;
  /* Leaving the story for its deck editor. Reported rather than routed: the
     shell owns the URL, and a route change unmounts this domain — so the run
     has to be on disk before the shell acts on this, and a refused write must
     leave the player where they are. */
  export let ondecks: () => void = () => undefined;
  export let onmainmenu: () => void = () => {
    globalThis.location.hash = "#/";
  };

  /* Which main-menu entry sent the player here, so the shell's menu and this
     domain's title screen are not two menus in a row (ADR-051). `null` is a
     story route reached any other way — a bookmark, the address bar, a duel
     handing a settled session back — which starts fresh unless resumeState
     supplies a checkpoint. Internal editor returns use "continue".

     The union is written out rather than imported: it is the shell's
     `StoryEntryIntent` (`src/shell/shell-store.ts`), and the visual novel may
     not reach into the shell for three string literals. */
  export let storyEntryIntent: "new" | "continue" | "load" | null = null;

  const CHECKPOINT_FAILED =
    "Your progress could not be saved, so the duel was not started. Free some storage and try again.";
  const HANDOFF_INTERRUPTED =
    "The duel was interrupted before it started. Try again or return to the map.";
  const DECK_UNPLAYABLE =
    "The deck this save is set to duel with cannot be played. Return to the map and choose another, or repair it in the deck editor.";

  interface StoryHeaderConfig {
    readonly showShop: boolean;
    readonly showDecks: boolean;
    readonly title: string | null;
    readonly objective: string | null;
    readonly showSettings: boolean;
  }

  /** Keeps global story chrome derived from screen state in one place. */
  function storyHeaderConfig(
    current: StoryState,
    setName: string,
    openedCount: number,
  ): StoryHeaderConfig {
    const title =
      current.screen === "map"
        ? "City signal map"
        : current.screen === "shop-greeting" || current.screen === "shop-browse"
          ? "Card Shop"
          : current.screen === "shop-cards"
            ? setName || "Card list"
            : current.screen === "shop-sell"
              ? "Sell Cards"
              : current.screen === "shop-opening"
                ? "Opening packs"
                : current.screen === "shop-results"
                  ? `You opened ${String(openedCount)} cards`
                  : null;
    const hasStoryContext =
      current.screen !== "title" && current.screen !== "load";
    return {
      showShop: current.screen === "narrative" || current.screen === "map",
      showDecks: hasStoryContext,
      title,
      objective: current.screen === "map" ? current.objective : null,
      showSettings: true,
    };
  }

  /* The screens that need the card database. The shop ones name, picture or
     price a card; greeting and browse list sets rather than cards, so neither
     pays for the read. The briefing needs it to decide which of the save's
     decks may be fielded, and refuses to decide without it. */
  const CATALOG_SCREENS: ReadonlySet<StoryScreen> = new Set([
    "pre-battle",
    "shop-cards",
    "shop-opening",
    "shop-results",
    "shop-sell",
  ]);

  /* The overlays expose one manual slot and the autosave stream; the store
     carries three manual slots and the pre-duel checkpoint for the duel
     handoff, which writes them without going through this screen. */
  const MANUAL_SLOT: StorySlotKey = "manual:1";
  const AUTOSAVE_SLOT: StorySlotKey = "autosave";
  /* Auto and Skip read their pacing from here; the settings overlay writes
     it. Reader preferences, so they live outside the save slots. */
  const reportPreferenceFailure = (error: StorageFailure): void => {
    storageOperationError = `Settings could not be saved: ${error.code}`;
  };
  const playbackSettings = createStoryPlaybackSettingsStore(
    initialPlaybackSettings,
    playbackSettingsPort,
    reportPreferenceFailure,
  );

  const entryIntent = storyEntryIntent;
  const freshEntry = entryIntent === "new" && resumeState === null;
  let state =
    resumeState !== null
      ? {
          ...restoreStoryState(resumeState),
          narrativeIndex: resolveSavedBeat(
            resumeState,
            binding,
            (
              release.chapters.find((item) => item.id === binding.chapterId) ??
              chapter
            ).document!,
          ),
        }
      : entryIntent === null || entryIntent === "new"
        ? reduceStory(
            createInitialStoryState(),
            {
              type: "new-game",
              starterGrant: buildInstalledStarterGrant(chapter, ruleset),
            },
            document,
          )
        : createInitialStoryState();
  /* A restored checkpoint with no result to apply is a handoff that never
     produced one — a duel that was never mounted, or a session route that
     resolved to nothing. It lands here with a retry rather than on a screen
     waiting for a duel nobody is running. */
  let handoffError: string | null =
    resumeState !== null &&
    resumeState.screen === "battle-mock" &&
    resolution === null
      ? HANDOFF_INTERRUPTED
      : null;
  let appliedResolution: StoryDuelResolution | null = null;
  /* Read once, at mount, for the same reason `appliedResolution` above takes a
     resolution once: the entry belongs to the click that chose it, and a later
     flush of the prop must not throw a player who has walked on back to the
     screen they came in by. */
  let manualState: StoryState | null = null;
  let autosaveState: StoryState | null = null;
  let saveRequest = 0;
  let intendedSave: {
    state: StoryState;
    story: StoryBinding;
    revision: number;
  } | null = null;
  let latestSaveSlot: "manual" | "autosave" | null = null;
  let entryStorageError = initialStorageError;
  let storageOperationError: string | null = null;
  let overlay: Overlay = null;
  let overlayTrigger: HTMLElement | null = null;
  let saveMode:
    "idle" | "loading" | "saving" | "success" | "overwrite" | "failure" =
    "idle";
  let autosaveStatus: "idle" | "pending" | "success" | "failure" = "idle";
  let dirty = false;
  let inputId = 0;
  let focusedScreen: StoryScreen = state.screen;
  let shopData: ShopSetData | null = state.screen.startsWith("shop-")
    ? installedShopSetData(
        release.chapters.flatMap((chapter) => chapter.sets),
        chapter.commerce,
        chapter.shopId,
      )
    : null;
  const mediaLeases: StoryMediaLease[] = [];
  const mediaSubscriptions: (() => void)[] = [];
  const mediaAbort = new AbortController();
  let mapImageUrl: string | null = null;
  let imageError: string | null = null;
  let destroyed = false;
  let mounted = false;
  let mapImageRequested = false;
  let loadedSetImagesFor: ShopSetData | null = null;
  let setImageUrls: Readonly<Record<string, string | null>> = Object.create(
    null,
  ) as Record<string, string | null>;
  let pendingSetImages: Record<string, string | null> = Object.create(
    null,
  ) as Record<string, string | null>;
  let hasPendingSetImages = false;
  let setImageFlushScheduled = false;
  let setImageFlushFrame: number | null = null;
  let shopDataError: string | null = null;
  let shopDataLoading = false;
  /* Full views, not a name/image projection: `resolveCardRarity` infers a
     rarity from ATK/type fields when the shop data misses a code. Built
     lazily once the player enters a catalog screen, or immediately if the
     mounted route already opens on one. */
  let catalogReady = CATALOG_SCREENS.has(state.screen);
  let cardViewByCode: ReadonlyMap<number, DeckBuilderCardView> = catalogReady
    ? catalogByCode(cardsDeckCatalog(cards))
    : new Map();
  let catalogError: string | null = null;
  let catalogLoading = false;
  let boosterDialogOpen = false;
  let root: HTMLElement;
  let playback: PlaybackMode = "off";
  let playbackMessage: string | null = null;
  const toasts = getContext<ToastPublisher | undefined>(TOAST_CONTEXT_KEY);
  let playbackTimer: ReturnType<typeof setTimeout> | null = null;
  let playbackKey = "";
  /* Profile-wide rather than per save: skip fast-forwards what this player has
     read, including beats read in a run that was later loaded over. */
  let readBeats: ReadonlySet<string> = initialReadLog;

  const EMPTY_SHOP_NAMES: ReadonlyMap<number, string> = new Map();

  let cachedReleaseForSets: StoryRelease | null = null;
  let cachedStorySetById: Readonly<Record<string, StorySet>> = Object.create(
    null,
  ) as Record<string, StorySet>;
  function getStorySetById(
    rel: StoryRelease,
  ): Readonly<Record<string, StorySet>> {
    if (rel === cachedReleaseForSets) return cachedStorySetById;
    const dict = Object.create(null) as Record<string, StorySet>;
    for (let i = 0; i < rel.chapters.length; i++) {
      const sets = rel.chapters[i]!.sets;
      for (let j = 0; j < sets.length; j++) {
        const entry = sets[j]!;
        if (dict[entry.id] === undefined) dict[entry.id] = entry;
      }
    }
    cachedReleaseForSets = rel;
    cachedStorySetById = dict;
    return dict;
  }

  interface StoryDocumentIndex {
    readonly beatById: Readonly<Record<string, StoryDocument["beats"][number]>>;
    readonly chainNodeByBeatId: Readonly<
      Record<string, NonNullable<StoryDocument["chain"]>["nodes"][number]>
    >;
  }
  function indexStoryDocument(doc: StoryDocument): StoryDocumentIndex {
    const beatById = Object.create(null) as Record<
      string,
      StoryDocument["beats"][number]
    >;
    for (let i = 0; i < doc.beats.length; i++) {
      const entry = doc.beats[i]!;
      if (beatById[entry.id] === undefined) beatById[entry.id] = entry;
    }
    const chainNodeByBeatId = Object.create(null) as Record<
      string,
      NonNullable<StoryDocument["chain"]>["nodes"][number]
    >;
    if (doc.chain !== undefined) {
      for (let i = 0; i < doc.chain.nodes.length; i++) {
        const node = doc.chain.nodes[i]!;
        if (chainNodeByBeatId[node.beatId] === undefined)
          chainNodeByBeatId[node.beatId] = node;
      }
    }
    return { beatById, chainNodeByBeatId };
  }

  function makeSetImageUrlLookup(
    urls: Readonly<Record<string, string | null>>,
  ): (entry: ShopSetEntry) => string | null {
    return (entry) => {
      const resolved = urls[entry.id];
      return resolved !== undefined ? resolved : (entry.imageUrl ?? null);
    };
  }

  function buildShopBrowseSets(
    data: ShopSetData,
    currentBinding: StoryBinding,
  ): readonly ShopSetEntry[] {
    const progress = campaignProgress(currentBinding);
    return data.sets.map((set) => ({
      ...set,
      released: isSetReleased(data, set.id, progress),
    }));
  }

  onDestroy(() => {
    destroyed = true;
    stopPlaybackTimer();
    if (
      setImageFlushFrame !== null &&
      typeof globalThis.cancelAnimationFrame === "function"
    ) {
      globalThis.cancelAnimationFrame(setImageFlushFrame);
      setImageFlushFrame = null;
    }
    pendingSetImages = Object.create(null) as Record<string, string | null>;
    hasPendingSetImages = false;
    mediaAbort.abort();
    mediaSubscriptions.forEach((unsubscribe) => unsubscribe());
    mediaLeases.forEach((lease) => lease.release());
  });

  onMount(() => {
    mounted = true;
    if (resumeState !== null || resolution !== null) onhandled();
    /* Fresh entry already holds current package defaults and starter grant.
       Reading old slots here would couple New Game to Continue before player
       has chosen any save action. Continue/load still hydrate before applying
       their intent. */
    if (!freshEntry && resumeState === null)
      void hydrate()
        .then(() => applyEntryIntent())
        .catch((error: unknown) => {
          if (destroyed) return;
          storageOperationError = errorMessage(error);
          if (entryIntent === "continue") onmainmenu();
        });
    ensureScreenMedia();
  });

  /** Applies shell menu intent after save hydration. */
  function applyEntryIntent(): void {
    if (destroyed) return;
    if (state.screen !== "title") return;
    if (entryIntent === "load") go("load");
    else if (entryIntent === "continue") {
      if (state.progressExists) continueGame();
      else onmainmenu();
    } else if (entryIntent === "new") newGame();
  }

  /** Re-reads both player-visible slots and rebuilds what the title screen
      offers. Returns whether storage answered cleanly. */
  async function hydrate(): Promise<boolean> {
    const [manual, autosave] = await Promise.all([
      saves.read(MANUAL_SLOT),
      saves.read(AUTOSAVE_SLOT),
    ]);
    if (destroyed) return false;
    manualBinding = manual.kind === "ready" ? manual.envelope.story : null;
    autosaveBinding =
      autosave.kind === "ready" ? autosave.envelope.story : null;
    autosaveRevision =
      autosave.kind === "ready" ? autosave.envelope.revision : 0;
    onautosaverevision(autosaveRevision);
    manualState =
      manual.kind === "ready" &&
      manual.envelope.story.chapterId === binding.chapterId
        ? manual.envelope.state
        : null;
    autosaveState =
      autosave.kind === "ready" &&
      autosave.envelope.story.chapterId === binding.chapterId
        ? autosave.envelope.state
        : null;
    latestSaveSlot = newerSlot(manual, autosave);
    storageOperationError = readProblem(manual) ?? readProblem(autosave);
    state = {
      ...state,
      progressExists:
        manualState !== null || autosaveState !== null || state.progressExists,
    };
    return storageOperationError === null;
  }

  /** Which slot Continue should resume, decided by when each was written so
      the store never has to keep a "latest" pointer of its own. */
  function newerSlot(
    manual: StorySaveReadResult,
    autosave: StorySaveReadResult,
  ): "manual" | "autosave" | null {
    if (manual.kind !== "ready")
      return autosave.kind === "ready" ? "autosave" : null;
    if (autosave.kind !== "ready") return "manual";
    return autosave.envelope.savedAt >= manual.envelope.savedAt
      ? "autosave"
      : "manual";
  }

  function readProblem(result: StorySaveReadResult): string | null {
    if (result.kind === "corrupt") return `${result.slot}: ${result.reason}`;
    if (result.kind === "incompatible")
      return result.reason === "content-composition"
        ? `${result.slot}: this save requires a different mod composition. Restore its required mod versions and restart preparation.`
        : `${result.slot}: save schema ${String(result.found)} is incompatible`;
    return null;
  }

  function writeProblem(result: StorySaveWriteResult): string {
    if (result.kind === "stale")
      return `Save was changed elsewhere (revision ${String(result.currentRevision)})`;
    if (result.kind === "failed")
      return result.reason === "quota"
        ? "Storage is full"
        : result.reason === "unavailable"
          ? "Storage is unavailable"
          : "Storage write failed";
    return "";
  }

  afterUpdate(() => {
    if (
      state.screen.startsWith("shop-") &&
      shopData === null &&
      !shopDataLoading &&
      shopDataError === null
    )
      void loadShopData();
    if (
      CATALOG_SCREENS.has(state.screen) &&
      !catalogReady &&
      !catalogLoading &&
      catalogError === null
    )
      loadCatalog();
    ensureScreenMedia();
  });

  afterUpdate(() => {
    if (state.screen === focusedScreen) return;
    focusedScreen = state.screen;
    queueMicrotask(() => {
      /* Scoped to this domain's own root: the shell mounts other domains in
         the same document, so a document-wide `h1` lookup could steal focus
         into one of them. */
      const heading = root?.querySelector<HTMLElement>("h1");
      if (heading !== null && heading !== undefined) {
        heading.tabIndex = -1;
        heading.focus();
      }
    });
  });

  $: inShop = state.screen.startsWith("shop-");
  $: if (
    inShop &&
    shopData === null &&
    !shopDataLoading &&
    shopDataError === null
  ) {
    void loadShopData();
  }
  $: if (
    CATALOG_SCREENS.has(state.screen) &&
    !catalogReady &&
    !catalogLoading &&
    catalogError === null
  ) {
    loadCatalog();
  }
  $: needsShopNames =
    state.screen === "shop-sell" ||
    state.screen === "shop-opening" ||
    state.screen === "shop-results";
  $: shopNameByCode = needsShopNames
    ? resolveShopNameByCode(shopData)
    : EMPTY_SHOP_NAMES;
  /* Null until both card sources are in hand: rarity decides what a card
     sells for, and resolving it without the shop data degrades every unknown
     card to `common` — as does resolving it without the catalog, which is
     what `resolveCardRarity` infers a rarity from for a code no set sells. A
     sale is irreversible, so the screen waits rather than pays the floor
     price for a ghost rare. Gated to `shop-sell` so unrelated screens do not
     rebuild 14.8k collection rows on every dialogue click. */
  $: sellableCards =
    state.screen !== "shop-sell" || shopData === null || !catalogReady
      ? null
      : Object.entries(state.collection).map(([codeKey, owned]) => {
          const code = Number(codeKey);
          const view = cardViewByCode.get(code);
          return {
            code,
            owned,
            name: shopNameByCode.get(code) ?? view?.name ?? `#${code}`,
            imageUrl: view?.imageUrl ?? null,
            rarity: resolveCardRarity(code, shopData, view),
          };
        });
  $: boosterTotal = inShop
    ? Object.values(state.boosters).reduce((a, b) => a + b, 0)
    : 0;
  $: openedCardViews =
    state.screen === "shop-opening" || state.screen === "shop-results"
      ? (state.openedCards ?? []).map(({ code, rarity }) => {
          const view = cardViewByCode.get(code) ?? null;
          return {
            code,
            rarity,
            name: shopNameByCode.get(code) ?? view?.name ?? `#${code}`,
            imageUrl: view?.imageUrl ?? null,
            /* The whole catalog card, for the reveal screen's zoom: name and art are
               enough to draw a tile, not to read out an effect. Null until the catalog
               lands, which the zoom reads as "nothing to magnify yet". */
            view,
          };
        })
      : [];
  $: shopBrowseSets =
    state.screen === "shop-browse" && shopData !== null
      ? buildShopBrowseSets(shopData, binding)
      : null;
  $: shopSetImageUrlFor = makeSetImageUrlLookup(setImageUrls);
  $: shopSet =
    state.screen === "shop-cards"
      ? (shopSetById(shopData, state.shopSetId) ?? null)
      : null;
  $: shopSetName = shopSet?.name ?? "";
  $: shopPrintings =
    state.screen === "shop-cards" && state.shopSetId !== null
      ? (getStorySetById(release)[state.shopSetId]?.cards ?? [])
      : [];
  $: shopCards =
    state.screen === "shop-cards"
      ? shopPrintings.map((card) => {
          /* The set data lists what is for sale; what a card does comes from the
             catalog, which this screen already waits on for the art. Both are
             absent for the frame before it lands, and the shared preview panel
             renders a name with no text rather than a claim about the card. */
          const view = cardViewByCode.get(card.code);
          return {
            key: JSON.stringify([
              card.code,
              card.printingCode,
              card.sourceRarity,
              card.sourceRarityCode,
            ]),
            code: card.code,
            name: card.name,
            description: view?.description ?? "",
            imageUrl: view?.imageUrl ?? null,
            rarity: card.rarity,
            priceDp:
              shopData?.economy === undefined
                ? singlePriceDp(card.rarity)
                : shopData.economy.sellPrices[card.rarity] *
                  shopData.economy.singlesMultiplier,
          };
        })
      : [];
  /* Null until the catalog lands, which the briefing renders as "still
     checking" rather than as a refusal: an empty catalog calls every card
     missing, so a verdict reached from one would lock the save out of every
     deck it owns. Scoped to the screen that asks, because it revalidates every
     deck in the save on every flush. */
  $: preBattleDeckChoices =
    state.screen === "pre-battle" && catalogReady
      ? preBattleDeckOptions(state, cardViewByCode, ruleset)
      : null;
  $: header = storyHeaderConfig(state, shopSetName, openedCardViews.length);
  $: mapReturnTarget = mapReturnScreen(state);
  $: applyResolution(resolution);
  $: encounterLabel =
    state.encounterId === null
      ? "the duel"
      : ENCOUNTER_LABELS[state.encounterId];
  $: documentIndex = indexStoryDocument(document);
  $: beat =
    document.beats[Math.min(state.narrativeIndex, document.beats.length - 1)]!;
  $: chainNode = documentIndex.chainNodeByBeatId[beat.id];
  $: activeChoices = document.chain
    ? chainNode === undefined || chainNode.choices.length === 0
      ? []
      : document.choices.filter((c) =>
          chainNode.choices.some((choice) => choice.id === c.id),
        )
    : beat.id === chapterModule.choiceBeatId && state.choice === null
      ? document.choices
      : [];
  $: historyEntries =
    overlay !== "history"
      ? []
      : document.chain
        ? (state.visitedBeatIds ?? [beat.id]).flatMap((id) => {
            const visited = documentIndex.beatById[id];
            return visited
              ? [{ speaker: visited.speaker, text: visited.text }]
              : [];
          })
        : document.beats
            .slice(0, state.narrativeIndex + 1)
            .map(({ speaker, text }) => ({ speaker, text }));
  /* Playback is driven from here rather than from a reactive statement: it
     schedules an advance, and an advance is what re-runs it. The key makes
     that loop terminate at one timer per beat — an update that changes
     nothing playback depends on leaves the pending beat alone instead of
     restarting its countdown. */
  afterUpdate(() => {
    if (state.screen === "narrative") markRead(beat.id);
    const key = [
      playback,
      state.screen,
      state.narrativeIndex,
      activeChoices.length,
      overlay ?? "none",
      readBeats.size,
      $playbackSettings.autoSpeedSeconds,
      $playbackSettings.skipUnread,
    ].join("|");
    if (key === playbackKey) return;
    playbackKey = key;
    drivePlayback();
  });

  /** Records a beat as read the moment it is on screen, which is what Skip
      later consults. Written through on every new beat: a session that ends
      in a crash still keeps what was read up to it. */
  function markRead(id: string): void {
    const next = withBeatRead(readBeats, id);
    if (next === readBeats) return;
    readBeats = next;
    if (readLogPort !== null)
      void readLogPort.markRead(id).then(
        (result) => {
          if (result.kind === "failed") reportPreferenceFailure(result.error);
        },
        () => reportPreferenceFailure({ code: "STORAGE_UNAVAILABLE" }),
      );
  }

  function stopPlaybackTimer(): void {
    if (playbackTimer === null) return;
    clearTimeout(playbackTimer);
    playbackTimer = null;
  }

  function togglePlayback(mode: "auto" | "skip"): void {
    playbackMessage = null;
    playback = playback === mode ? "off" : mode;
  }

  /** The single owner of the playback timer: one beat is never queued twice,
      and a run that has to stop always says why instead of going quiet. */
  function drivePlayback(): void {
    stopPlaybackTimer();
    if (playback === "off") return;
    /* An overlay or a screen change is the player taking the scene back. */
    if (state.screen !== "narrative" || overlay !== null) {
      playback = "off";
      return;
    }
    const halt = playbackHalt(playback, {
      hasChoices: activeChoices.length > 0,
      atLastBeat: document.chain
        ? chainNode?.next == null
        : state.narrativeIndex >= document.beats.length - 1,
      nextBeatRead: readBeats.has(
        (document.chain
          ? chainNode?.next
          : document.beats[state.narrativeIndex + 1]?.id) ?? "",
      ),
      skipUnread: $playbackSettings.skipUnread,
    });
    if (halt !== null) {
      const message = playbackNotice(playback, halt);
      if (toasts === undefined) playbackMessage = message;
      else toasts.show({ message, tone: "info" });
      playback = "off";
      return;
    }
    playbackTimer = setTimeout(
      () => {
        playbackTimer = null;
        advanceBeat();
      },
      playbackDelayMs(playback, $playbackSettings.autoSpeedSeconds),
    );
  }

  async function loadShopData(): Promise<void> {
    shopDataError = null;
    shopData = installedShopSetData(
      release.chapters.flatMap((chapter) => chapter.sets),
      chapter.commerce,
      chapter.shopId,
    );
  }

  function retainLease(
    lease: StoryMediaLease | null,
    changed: (url: string) => void,
  ): string | null {
    if (lease === null) return null;
    if (destroyed) {
      lease.release();
      return null;
    }
    mediaLeases.push(lease);
    const unsubscribe = lease.subscribe?.((url) => {
      if (!destroyed) changed(url);
    });
    if (unsubscribe) mediaSubscriptions.push(unsubscribe);
    return lease.url || null;
  }

  function flushSetImages(): void {
    setImageFlushScheduled = false;
    setImageFlushFrame = null;
    if (destroyed || !hasPendingSetImages) return;
    const next = Object.assign(
      Object.create(null) as Record<string, string | null>,
      setImageUrls,
      pendingSetImages,
    );
    pendingSetImages = Object.create(null) as Record<string, string | null>;
    hasPendingSetImages = false;
    setImageUrls = next;
  }

  function scheduleSetImageUpdate(setId: string, url: string | null): void {
    if (destroyed) return;
    const pending = pendingSetImages[setId];
    if (pending !== undefined) {
      if (pending === url) return;
    } else if (setImageUrls[setId] === url) {
      return;
    }
    pendingSetImages[setId] = url;
    hasPendingSetImages = true;
    if (setImageFlushScheduled) return;
    setImageFlushScheduled = true;
    if (typeof globalThis.requestAnimationFrame === "function") {
      setImageFlushFrame = globalThis.requestAnimationFrame(flushSetImages);
    } else {
      queueMicrotask(flushSetImages);
    }
  }

  function ensureScreenMedia(): void {
    if (!mounted || destroyed || media === null) return;
    if (state.screen === "map" && !mapImageRequested) {
      mapImageRequested = true;
      void loadMapImage();
    }
    if (
      state.screen === "shop-browse" &&
      shopData !== null &&
      loadedSetImagesFor !== shopData
    ) {
      loadedSetImagesFor = shopData;
      void loadSetImages(shopData);
    }
  }

  async function loadMapImage(): Promise<void> {
    if (media === null) return;
    try {
      mapImageUrl = retainLease(
        await media.acquireMap(chapter.id, mediaAbort.signal),
        (url) => {
          mapImageUrl = url || null;
        },
      );
    } catch {
      if (!destroyed) imageError = "Installed card images could not be read.";
    }
  }

  async function loadSetImages(data: ShopSetData): Promise<void> {
    if (media === null || data.sets.length === 0) return;
    const sets = data.sets;
    let nextIndex = 0;
    const concurrency = Math.min(32, sets.length);
    const worker = async (): Promise<void> => {
      while (!destroyed && !mediaAbort.signal.aborted) {
        const index = nextIndex++;
        if (index >= sets.length) return;
        const entry = sets[index]!;
        try {
          const lease = await media.acquireSetImage(
            entry.sourceSetId ?? entry.id,
            mediaAbort.signal,
          );
          const url = retainLease(lease, (updated) => {
            scheduleSetImageUpdate(entry.id, updated || null);
          });
          if (url !== null) scheduleSetImageUpdate(entry.id, url);
        } catch {
          // Optional set art: failed or dropped loads fall back to typographic tiles.
        }
      }
    };
    await Promise.all(Array.from({ length: concurrency }, worker));
  }

  /**
   * Reads the card database the shop names, pictures and prices cards from.
   *
   * Not awaited before the shop renders: this is a fetch of the whole packaged
   * snapshot, and every shop screen but Sell already has a name and a price
   * for each card from the shop data — the catalog only adds the art, which
   * folds in when it lands and falls back to the placeholder until then.
   * Sell is the exception and waits on `catalogReady`, because it is the one
   * screen whose numbers the catalog changes.
   */
  function loadCatalog(): void {
    catalogError = null;
    cardViewByCode = catalogByCode(cardsDeckCatalog(cards));
    catalogReady = true;
    catalogLoading = false;
  }

  /** One Retry for the sell screen, which reads both sources and so can be
      held up by either. Retries only what actually failed. */
  function retrySellSources(): void {
    if (shopDataError !== null) {
      shopDataError = null;
      void loadShopData();
    }
    if (catalogError !== null) loadCatalog();
  }

  /** Opens only what the loaded data can fill. A pick naming a set with no
      contents — a tampered save, or a data file that dropped the set — grants
      nothing, so its packs stay on the shelf instead of being spent on a
      reveal that has no cards in it. */
  function openPicks(
    picks: readonly { readonly setId: string; readonly count: number }[],
    mode: "sequential" | "all",
  ): void {
    boosterDialogOpen = false;
    const data = shopData;
    if (data === null) return;
    const contents = (setId: string) => contentsOf(data, setId);
    const openable = openablePicks(picks, contents);
    if (openable.length === 0) return;
    dispatch({
      type: "open-boosters",
      picks: openable,
      mode,
      cards: openBoosters(openable, contents, Math.random, (id) =>
        shopProductById(data, id),
      ),
    });
  }

  function go(screen: StoryScreen): void {
    state = transitionStoryScreen(state, screen);
    overlay = null;
  }
  function dispatch(command: Parameters<typeof reduceStory>[1]): void {
    const next = reduceStory(
      state,
      command,
      document,
      shopData === null
        ? undefined
        : {
            data: shopData,
            progress: campaignProgress(binding),
            catalog: cardViewByCode,
          },
    );
    if (next !== state && !["continue", "load", "reset"].includes(command.type))
      dirty = true;
    state = next;
    binding = recordCampaignProgress(
      binding,
      state,
      chapterModule,
      document.beats[state.narrativeIndex]?.id,
    );
  }
  function newGame(): void {
    autosaveRevision = 0;
    onautosaverevision(0);
    binding = initialBinding;
    dispatch({
      type: "new-game",
      starterGrant: buildInstalledStarterGrant(chapter, ruleset),
    });
  }
  /** Takes the one result this encounter is allowed to produce. A resolution
      already applied is ignored, so a re-render cannot advance the story a
      second time on the same duel. */
  function applyResolution(next: StoryDuelResolution | null): void {
    if (next === null || next === appliedResolution) return;
    appliedResolution = next;
    handoffError = null;
    dispatch({ type: "battle-result", result: storyBattleResult(next) });
    dirty = true;
  }

  /** Asks the shell for a duel, with the deck this save is set to fight it
      with. Nothing here starts one: the answer is only whether the pre-duel
      checkpoint survived, and a checkpoint that did not leaves the player on
      this screen with the attempt still available.

      The save is read once, up front. Resolving the deck is a read of the card
      database, so there is a gap between the click and the handoff that the
      player can leave through — and a checkpoint written from the state as it
      stands after that would record a screen they already walked away from. */
  async function beginHandoff(): Promise<void> {
    const current = structuredClone(state);
    const currentBinding = structuredClone(binding);
    const encounterId = current.encounterId;
    if (encounterId === null) {
      handoffError = HANDOFF_INTERRUPTED;
      return;
    }
    handoffError = null;
    try {
      /* The briefing already refused every deck this save cannot field, so a
         null here is the same save answering differently — a card database
         that changed under it, or a retry reached from the outcome screen
         without ever passing the briefing. */
      const deck = await encounterDeck(current, cards, ruleset);
      if (deck === null) {
        handoffError = DECK_UNPLAYABLE;
        return;
      }
      const outcome = await onencounter({
        encounterId,
        label: ENCOUNTER_LABELS[encounterId],
        state: current,
        story: currentBinding,
        deck,
      });
      if (outcome === "checkpoint-failed") handoffError = CHECKPOINT_FAILED;
      else if (outcome === "deck-rejected") handoffError = DECK_UNPLAYABLE;
    } catch {
      /* The card database or the duel's own chunk never arrived. Both are a
         duel that did not start for a reason retrying can fix, which is what
         this screen already offers. */
      handoffError = HANDOFF_INTERRUPTED;
    }
  }

  function startEncounter(): void {
    dispatch({ type: "start-battle" });
    void beginHandoff();
  }

  function retryEncounter(): void {
    state = transitionStoryScreen(
      { ...state, outcome: null, outcomeScene: null },
      "battle-mock",
    );
    void beginHandoff();
  }

  function returnToMap(): void {
    handoffError = null;
    state = transitionStoryScreen(state, "map");
  }

  function resumeMapOrigin(): void {
    const target = mapReturnScreen(state);
    if (target === "battle-mock") {
      retryEncounter();
      return;
    }
    state = transitionStoryScreen(
      target.startsWith("shop-")
        ? { ...state, shopReturnScreen: "map" }
        : state,
      target,
    );
    overlay = null;
  }

  function resumeSnapshot(snapshot: StoryState): void {
    let beatIndex: number;
    try {
      beatIndex = resolveSavedBeat(snapshot, binding, document);
    } catch (error) {
      storageOperationError =
        error instanceof Error ? error.message : "STORY_SAVE_UNAVAILABLE";
      return;
    }
    state = {
      ...restoreStoryState(snapshot),
      narrativeIndex: beatIndex,
      screen: snapshot.savedScreen,
    };
    inputId = snapshot.lastInputId ?? 0;
    dirty = false;
  }
  function continueGame(): void {
    const snapshot =
      latestSaveSlot === "manual"
        ? manualState
        : latestSaveSlot === "autosave"
          ? autosaveState
          : (autosaveState ?? manualState);
    if (snapshot !== null) {
      binding =
        (latestSaveSlot === "manual" ? manualBinding : autosaveBinding) ??
        binding;
      resumeSnapshot(snapshot);
    } else dispatch({ type: "continue" });
  }
  function loadSlot(slot: "manual" | "autosave"): void {
    const snapshot = slot === "manual" ? manualState : autosaveState;
    if (snapshot !== null) {
      binding =
        (slot === "manual" ? manualBinding : autosaveBinding) ?? binding;
      resumeSnapshot(snapshot);
    }
  }
  async function deleteManualSave(): Promise<boolean> {
    try {
      await saves.clear(MANUAL_SLOT);
    } catch (error) {
      storageOperationError = `Delete failed: ${errorMessage(error)}`;
      return false;
    }
    manualState = null;
    if (latestSaveSlot === "manual")
      latestSaveSlot = autosaveState === null ? null : "autosave";
    state = {
      ...state,
      progressExists: autosaveState !== null,
    };
    return true;
  }
  /** Advance the player asked for. Any manual input ends playback: the reader
      taking the scene back is exactly what Auto and Skip yield to. */
  function advance(): void {
    if (playback !== "off") {
      playback = "off";
      playbackMessage = null;
    }
    advanceBeat();
  }
  function advanceBeat(): void {
    if (!document.chain && state.narrativeIndex >= document.beats.length - 1) {
      dispatch({ type: "go-to-map" });
      return;
    }
    inputId += 1;
    dispatch({ type: "advance", inputId });
  }
  function choose(choice: ChoiceId): void {
    dispatch({ type: "choose", choice });
  }
  function openOverlay(
    value: Overlay,
    event?: Event,
    preserveTrigger = false,
  ): void {
    if (!preserveTrigger)
      overlayTrigger =
        event?.currentTarget instanceof HTMLElement
          ? event.currentTarget
          : globalThis.document.activeElement instanceof HTMLElement
            ? globalThis.document.activeElement
            : null;
    saveRequest += 1;
    intendedSave = null;
    overlay = value;
    if (value === "save") void openSave();
  }
  function closeOverlay(): void {
    saveRequest += 1;
    intendedSave = null;
    overlay = null;
  }
  async function openSave(): Promise<void> {
    const request = ++saveRequest;
    const snapshot = structuredClone({ ...state, savedScreen: state.screen });
    const savedBinding = structuredClone(binding);
    intendedSave = null;
    saveMode = "loading";
    try {
      const manual = await saves.read(MANUAL_SLOT);
      if (destroyed || request !== saveRequest || overlay !== "save") return;
      storageOperationError = readProblem(manual);
      if (storageOperationError !== null) {
        saveMode = "failure";
        return;
      }
      intendedSave = {
        state: snapshot,
        story: savedBinding,
        revision: manual.kind === "ready" ? manual.envelope.revision : 0,
      };
      saveMode = manual.kind === "ready" ? "overwrite" : "idle";
    } catch (error) {
      if (destroyed || request !== saveRequest || overlay !== "save") return;
      storageOperationError = errorMessage(error);
      saveMode = "failure";
    }
  }
  // Confirmation authorizes only the snapshot/revision shown by openSave.
  async function manualSave(): Promise<void> {
    const intended = intendedSave;
    if (intended === null || saveMode === "saving") return;
    const request = saveRequest;
    saveMode = "saving";
    try {
      const result = await saves.write(
        MANUAL_SLOT,
        intended.state,
        intended.revision,
        intended.story,
      );
      if (destroyed || request !== saveRequest || overlay !== "save") return;
      intendedSave = null;
      saveMode = result.kind === "written" ? "success" : "failure";
      if (result.kind === "written") {
        manualBinding = intended.story;
        manualState = intended.state;
        latestSaveSlot = "manual";
        dirty = false;
        if (toasts !== undefined) {
          closeOverlay();
          toasts.show({ message: "Game saved.", tone: "success" });
        }
      } else storageOperationError = writeProblem(result);
    } catch (error) {
      if (destroyed || request !== saveRequest || overlay !== "save") return;
      intendedSave = null;
      storageOperationError = errorMessage(error);
      saveMode = "failure";
    }
  }
  async function retryManualSave(): Promise<void> {
    await openSave(); // Re-read, then require a new confirmation; never silently rebase.
  }
  async function autosaveProgress(): Promise<void> {
    await autosaveReward(state.screen);
  }
  let autosaveTail: Promise<void> = Promise.resolve();
  async function autosaveReward(
    savedScreen: StoryScreen = "reward",
  ): Promise<void> {
    autosaveStatus = "pending";
    const snapshot = structuredClone({
      ...state,
      savedScreen,
    });
    const savedBinding = structuredClone(binding);
    const stateAtRequest = state;
    const previousWrite = autosaveTail;
    let releaseWrite!: () => void;
    autosaveTail = new Promise<void>((resolve) => {
      releaseWrite = resolve;
    });
    await previousWrite;
    try {
      const result = await saves.write(
        AUTOSAVE_SLOT,
        snapshot,
        autosaveRevision,
        savedBinding,
      );
      autosaveStatus =
        result.kind === "written"
          ? toasts === undefined
            ? "success"
            : "idle"
          : "failure";
      if (result.kind === "written") {
        autosaveRevision = result.revision;
        onautosaverevision(autosaveRevision);
        autosaveBinding = savedBinding;
        autosaveState = snapshot;
        latestSaveSlot = "autosave";
        if (state === stateAtRequest) dirty = false;
        toasts?.show({ message: "Autosave complete.", tone: "success" });
      } else storageOperationError = writeProblem(result);
    } finally {
      releaseWrite();
    }
  }
  /** Leaves for the deck editor, but only once this run is on disk.

      The editor opens the newest of the two player slots and the shell unmounts
      this domain the moment the route changes, so a briefing reached through a
      new game, a shop trip and a walk to the arena would otherwise take all
      three with it. A refused write keeps the player on the briefing with the
      storage banner, the way a refused checkpoint keeps them on the handoff
      screen rather than starting a duel it could not record.

      Storage already known bad is tried again rather than refused up front, as
      the two save paths above refuse it: those report into a dialog the player
      opened, while this one is the only way off a screen that is already
      blocking them, and a permission or quota that has since been fixed must
      not keep them there. */
  async function openDeckEditor(): Promise<void> {
    const snapshot = structuredClone({ ...state, savedScreen: state.screen });
    const savedBinding = structuredClone(binding);
    const result = await saves.write(
      AUTOSAVE_SLOT,
      snapshot,
      autosaveRevision,
      savedBinding,
    );
    if (result.kind !== "written") {
      storageOperationError = writeProblem(result);
      return;
    }
    autosaveRevision = result.revision;
    onautosaverevision(autosaveRevision);
    autosaveBinding = savedBinding;
    autosaveState = snapshot;
    latestSaveSlot = "autosave";
    dirty = false;
    ondecks();
  }

  async function retryAutosave(): Promise<void> {
    await autosaveReward();
  }
  function continueOutcome(): void {
    dispatch({ type: "continue-outcome" });
    if (state.screen === "reward") void autosaveReward();
  }
  function acknowledgeReward(): void {
    if (state.rewardAcknowledged) {
      go("map");
      return;
    }
    dispatch({ type: "acknowledge-reward" });
    void autosaveProgress();
  }
  async function reset(): Promise<void> {
    try {
      /* Every slot, not just the two this screen writes: a reset that left the
         duel checkpoint behind would resume a duel the story no longer has. */
      await Promise.all(STORY_SLOT_KEYS.map((slot) => saves.clear(slot)));
    } catch (error) {
      storageOperationError = `Reset failed: ${errorMessage(error)}`;
      return;
    }
    state = createInitialStoryState();
    manualState = null;
    autosaveRevision = 0;
    autosaveState = null;
    latestSaveSlot = null;
    storageOperationError = null;
    entryStorageError = null;
    dirty = false;
    autosaveStatus = "idle";
    saveMode = "idle";
    overlay = null;
  }
  function errorMessage(error: unknown): string {
    return error instanceof Error ? error.message : "Storage request failed";
  }
</script>

<div class="story-app" data-cy="story-app" bind:this={root}>
  <StoryTopBar
    dp={state.dp}
    showShop={header.showShop}
    showDecks={header.showDecks}
    title={header.title}
    objective={header.objective}
    showSettings={header.showSettings}
    onshop={() => dispatch({ type: "open-shop" })}
    ondecks={() => void openDeckEditor()}
    onsettings={() => openOverlay("settings")}
  >
    {#if inShop}
      <button
        type="button"
        class="secondary compact"
        data-cy="story-top-bar-boosters"
        onclick={() => (boosterDialogOpen = true)}>{boosterTotal} packs</button
      >
    {/if}
  </StoryTopBar>
  {#if imageError !== null}
    <p role="alert" data-cy="story-installed-image-error">{imageError}</p>
  {/if}
  {#if storageOperationError || entryStorageError}
    <section
      class="storage-error"
      role="alert"
      aria-labelledby="storage-error-heading"
      data-cy="story-storage-error"
    >
      <div data-cy="story-storage-error-copy">
        <h2 id="storage-error-heading" data-cy="story-storage-error-heading">
          Prototype storage needs attention
        </h2>
        <p data-cy="story-storage-error-message">
          {storageOperationError ?? entryStorageError}
        </p>
      </div>
      <button
        type="button"
        class="secondary"
        data-cy="story-storage-error-retry"
        onclick={() => {
          storageOperationError = null;
          entryStorageError = null;
        }}>Dismiss error</button
      >
      <button
        type="button"
        class="secondary"
        data-cy="story-storage-error-reset"
        onclick={() => void reset()}>Reset prototype storage</button
      >
    </section>
  {/if}
  <div class="story-body" data-cy="story-screen-body">
    {#if state.screen === "load"}
      <LoadScreen
        manualSummary={manualState === null
          ? null
          : storyChapterLabel(manualState)}
        autosaveSummary={autosaveState === null
          ? null
          : storyChapterLabel(autosaveState)}
        onload={loadSlot}
        ondelete={deleteManualSave}
        onback={onmainmenu}
      />
    {:else if state.screen === "narrative"}
      {#key beat.id}
        {@const eventMedia = chainNode?.media}
        {#if eventMedia}{#await import("./components/StoryEventMedia.svelte") then module}<svelte:component
              this={module.default}
              event={eventMedia}
              {media}
              chapterId={chapter.id}
              oncomplete={advanceBeat}
            />{/await}{/if}
      {/key}
      <NarrativeScreen
        {beat}
        narrativeIndex={state.narrativeIndex}
        choices={activeChoices}
        selectedChoice={state.choice}
        choiceResponse={beat.id === "choice-pause"
          ? state.choiceResponse
          : null}
        {playback}
        playbackNotice={playbackMessage}
        onadvance={advance}
        ontoggleplayback={togglePlayback}
        onchoose={choose}
        onutility={(utility) => openOverlay(utility)}
      />
    {:else if state.screen === "map"}
      <IllustratedMapScreen
        imageUrl={mapImageUrl}
        locations={state.locations}
        returnLabel={storyScreenLabel(mapReturnTarget)}
        onselect={(locationId: LocationId) =>
          dispatch({ type: "select-location", locationId })}
        onreturn={resumeMapOrigin}
      />
      {#if state.rewardAcknowledged}<section
          class="completion-panel"
          aria-label="Progression complete"
          data-cy="story-completion-panel"
        >
          <p data-cy="story-completion-message">
            <strong data-cy="story-completion-message-label"
              >Updated map:</strong
            > Old Arena completed. Archive available.
          </p>
          <button
            type="button"
            data-cy="story-completion-save"
            onclick={() => openOverlay("save")}>Save progress</button
          ><button
            type="button"
            class="secondary"
            data-cy="story-completion-end"
            onclick={() => go("end")}>End prototype</button
          >
        </section>{/if}
    {:else if state.screen === "pre-battle"}
      <PreBattleScreen
        opponentName={encounterLabel}
        allowReturn={true}
        decks={preBattleDeckChoices}
        deckRecords={state.decks}
        catalog={cardViewByCode}
        defaultDeckId={state.defaultDeckId}
        decksError={catalogError}
        onselectdeck={(id) => dispatch({ type: "deck-set-default", id })}
        onretrydecks={loadCatalog}
        onstart={startEncounter}
        onreturn={() => go("map")}
        onopendecks={openDeckEditor}
      />
    {:else if state.screen === "battle-mock"}
      <BattleHandoffScreen
        label={encounterLabel}
        error={handoffError}
        onretry={retryEncounter}
        onreturn={returnToMap}
      />
    {:else if state.screen === "outcome"}
      {#if state.outcome !== null}
        <OutcomeScreen
          outcome={state.outcome}
          oncontinue={continueOutcome}
          onretry={retryEncounter}
          onreturn={returnToMap}
        />
      {:else}
        <section
          role="alert"
          aria-labelledby="story-outcome-unavailable-heading"
          data-cy="story-outcome-unavailable"
        >
          <h1
            id="story-outcome-unavailable-heading"
            data-cy="story-outcome-unavailable-heading"
          >
            Duel result unavailable
          </h1>
          <p data-cy="story-outcome-unavailable-message">
            This story state has no duel result to resume.
          </p>
          <button
            type="button"
            class="story-danger"
            data-cy="story-outcome-unavailable-return"
            onclick={returnToMap}>Return to map</button
          >
        </section>
      {/if}
    {:else if inShop}
      <!-- One boundary for the whole shop, entered the way the shell enters a
         domain: `{#await}` around the import, a pending line, and something
         that says so if the chunk never arrives. -->
      {#await import("./shop/shop-screens.ts")}
        <!-- Announced rather than drawn, the way the shell announces
           `collection-pending`: the chunk is a cache read in the ordinary
           case, and a placeholder that flashes for a frame reads as a fault. -->
        <p class="visually-hidden" data-cy="story-shop-pending">
          Opening the shop
        </p>
      {:then shop}
        {#if state.screen === "shop-greeting"}
          <svelte:component
            this={shop.ShopGreetingScreen}
            onnavigate={(target) =>
              dispatch({
                type: "shop-navigate",
                to: target === "buy" ? "browse" : "sell",
              })}
            onleave={() => dispatch({ type: "leave-shop" })}
          />
        {:else if state.screen === "shop-browse"}
          <svelte:component
            this={shop.ShopBrowseScreen}
            sets={shopBrowseSets}
            imageUrlFor={shopSetImageUrlFor}
            error={shopDataError}
            dp={state.dp}
            onbuy={(setId, count) =>
              dispatch({
                type: "buy-packs",
                setId,
                count,
                released: isSetReleased(
                  shopData,
                  setId,
                  campaignProgress(binding),
                ),
              })}
            onviewcards={(setId) => dispatch({ type: "view-set-cards", setId })}
            onretry={() => {
              shopDataError = null;
              void loadShopData();
            }}
            onback={() => dispatch({ type: "shop-navigate", to: "greeting" })}
          />
        {:else if state.screen === "shop-cards"}
          <svelte:component
            this={shop.ShopCardListScreen}
            setName={shopSetName}
            singlesEnabled={shopData?.singles !== false}
            dp={state.dp}
            cards={shopCards}
            {imageSource}
            onbuysingle={(code, rarity) =>
              dispatch({ type: "buy-single", code, rarity })}
            onback={() => dispatch({ type: "shop-navigate", to: "browse" })}
          />
        {:else if state.screen === "shop-sell"}
          <svelte:component
            this={shop.ShopSellScreen}
            cards={sellableCards}
            sellPrices={shopData?.economy?.sellPrices ?? SELL_PRICE_DP}
            error={shopDataError ?? catalogError}
            {state}
            onsell={(items) => dispatch({ type: "sell-cards", items })}
            onretry={retrySellSources}
            onback={() => dispatch({ type: "shop-navigate", to: "greeting" })}
          />
        {:else if state.screen === "shop-opening"}
          <svelte:component
            this={shop.BoosterOpeningScreen}
            cards={openedCardViews}
            packSizes={state.openedPackSizes}
            settings={playbackSettings}
            onfinish={() => dispatch({ type: "finish-opening" })}
            onback={() => dispatch({ type: "acknowledge-opened" })}
          />
        {:else if state.screen === "shop-results"}
          <svelte:component
            this={shop.BoosterResultsScreen}
            cards={openedCardViews}
            oncontinue={() => dispatch({ type: "acknowledge-opened" })}
          />
        {/if}
      {:catch error}
        <!-- The shop's chunk never arrived: a stale build, a half-cached
           reload, an offline one. The way out is a reload, which the player is
           told about rather than sent through — a browser remembers a failed
           module load, so walking back in would fail the same way, and a
           reload from here would drop story progress since the last save.
           Leaving the shop keeps it, and keeps Save reachable. -->
        {@const reason =
          error instanceof Error ? error.message : "The shop could not load."}
        <section
          class="shop-load-error"
          role="alert"
          aria-labelledby="shop-load-error-heading"
          data-cy="story-shop-load-error"
        >
          <p class="eyebrow" data-cy="story-shop-load-error-eyebrow">
            Card shop stopped
          </p>
          <h1
            id="shop-load-error-heading"
            data-cy="story-shop-load-error-heading"
          >
            The shop could not open
          </h1>
          <p data-cy="story-shop-load-error-message">{reason}</p>
          <p data-cy="story-shop-load-error-advice">
            Reload the page to try again. Leave the shop first if you have
            progress you have not saved.
          </p>
          <button
            type="button"
            class="secondary"
            data-cy="story-shop-load-error-leave"
            onclick={() => dispatch({ type: "leave-shop" })}
            >Leave the shop</button
          >
        </section>
      {/await}
    {:else if state.screen === "reward"}
      <RewardScreen
        {autosaveStatus}
        onretry={() => void retryAutosave()}
        oncontinue={acknowledgeReward}
      />
    {:else}
      <main class="end-screen" data-cy="story-end-screen">
        <p class="eyebrow" data-cy="story-end-eyebrow">End of the prologue</p>
        <h1 data-cy="story-end-heading">Prototype complete</h1>
        <p data-cy="story-end-body">
          The authored prologue stops here. Later chapters continue from the
          updated map.
        </p>
        <div data-cy="story-end-actions">
          <button
            type="button"
            data-cy="story-end-replay"
            onclick={() => void reset()}>Replay from the title</button
          ><button
            type="button"
            class="secondary"
            data-cy="story-end-return-map"
            onclick={() => go("map")}>Return to the updated map</button
          >
        </div>
      </main>
    {/if}
  </div>

  {#if overlay === "history"}<HistoryOverlay
      entries={historyEntries}
      onclose={closeOverlay}
      restoreFocusTo={overlayTrigger}
    />
  {:else if overlay === "settings"}<SettingsOverlay
      settings={playbackSettings}
      onclose={closeOverlay}
      restoreFocusTo={overlayTrigger}
    />
  {:else if overlay === "pause"}<PauseOverlay
      unsaved={dirty}
      onclose={closeOverlay}
      restoreFocusTo={overlayTrigger}
      onaction={(action) => {
        if (action === "resume") closeOverlay();
        else if (action === "main-menu") onmainmenu();
        else if (action === "settings")
          openOverlay("settings", undefined, true);
        else openOverlay(action, undefined, true);
      }}
    />
  {:else if overlay === "save"}<SaveLoadOverlay
      mode={saveMode}
      onclose={closeOverlay}
      onsave={() => void manualSave()}
      onretry={() => void retryManualSave()}
      oncontinue={closeOverlay}
      restoreFocusTo={overlayTrigger}
    />
  {:else if overlay === "load"}<LoadOverlay
      manualSummary={manualState === null
        ? null
        : storyChapterLabel(manualState)}
      autosaveSummary={autosaveState === null
        ? null
        : storyChapterLabel(autosaveState)}
      onload={(slot) => {
        loadSlot(slot);
        closeOverlay();
      }}
      ondelete={deleteManualSave}
      onclose={closeOverlay}
      restoreFocusTo={overlayTrigger}
    />{/if}

  {#if boosterDialogOpen && shopData !== null}
    <!-- The same chunk the screens came from, so this import is a lookup in a
         map the browser has already filled: the pill that opens this dialog
         only renders inside the shop. Rendered from here rather than beside
         the screens so it stays the last modal in the document — that order is
         what `OverlayShell` reads to decide which dialog Escape closes. -->
    {#await import("./shop/shop-screens.ts") then shop}
      <svelte:component
        this={shop.BoosterInventoryDialog}
        boosters={state.boosters}
        setNameOf={(id) =>
          shopProductById(shopData, id)?.name ??
          shopSetById(shopData, id)?.name ??
          id}
        onopen={(picks) => openPicks(picks, "sequential")}
        onopenall={(picks) => openPicks(picks, "all")}
        onclose={() => {
          boosterDialogOpen = false;
        }}
      />
    {/await}
  {/if}
</div>

<style>
  /* The shell gives the story a fixed-size region inside the 16:9 stage, so
     the domain root fills that box rather than the viewport. */
  .story-app {
    position: relative;
    width: 100%;
    height: 100%;
    min-height: 0;
    display: grid;
    grid-template-rows: auto minmax(0, 1fr);
    contain: layout;
    overflow: hidden;
  }
  .story-body {
    position: relative;
    grid-row: 2;
    min-height: 0;
    overflow: hidden;
  }
  .storage-error {
    position: fixed;
    z-index: 45;
    top: max(0.5rem, env(safe-area-inset-top));
    left: 50%;
    width: min(48rem, calc(100% - 1rem));
    transform: translateX(-50%);
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 0.6rem;
    padding: 0.75rem;
    border: 2px solid var(--danger);
    border-radius: 0.5rem;
    background: color-mix(in srgb, var(--danger-surface) 95%, transparent);
  }
  .storage-error div {
    flex: 1 1 16rem;
  }
  .storage-error h2,
  .storage-error p {
    margin: 0.2rem;
  }
  .completion-panel {
    position: fixed;
    z-index: 10;
    left: 50%;
    bottom: max(1rem, env(safe-area-inset-bottom));
    width: min(40rem, calc(100% - 2rem));
    transform: translateX(-50%);
    padding: 1rem;
    border: 1px solid var(--story-accent);
    border-radius: 0.6rem;
    background: color-mix(in srgb, var(--bg) 95%, transparent);
    box-shadow: 0 1rem 3rem color-mix(in srgb, var(--shadow) 73%, transparent);
  }
  .completion-panel button {
    margin-right: 0.5rem;
  }
  .shop-load-error,
  .end-screen {
    min-height: 100%;
    display: grid;
    place-content: center;
    justify-items: start;
    gap: 1rem;
    height: 100%;
    min-height: 0;
    overflow: auto;
    padding: clamp(1rem, 8cqw, 7rem);
    background:
      radial-gradient(circle at 60% 30%, var(--field-glow), transparent 30%),
      var(--bg);
  }
  .shop-load-error p,
  .end-screen p {
    max-width: 50ch;
    line-height: 1.6;
  }
  .end-screen div {
    display: flex;
    flex-wrap: wrap;
    gap: 0.6rem;
  }
</style>
