<script lang="ts">
  import type { CardImageSource } from "../../cards/images/index.ts";
  export let images: CardImageSource | null = null;
  import { tick } from "svelte";
  import type {
    DeckRecord,
    DeckValidationIssue,
    DeckZone,
  } from "../../decks/contracts/index.ts";
  import type { PickedCard } from "../drag-state.ts";
  import {
    FIFTEEN_CARD_GRID,
    mainDeckGridPlan,
  } from "../../decks/editing/index.ts";
  import type { DeckBuilderCardView } from "../../decks/catalog/index.ts";
  import {
    type PinnedDeckRuleset,
    unlimitedCardOwnership,
    type CardOwnership,
  } from "../../decks/validation/index.ts";
  import DeckZoneGrid from "./DeckZoneGrid.svelte";

  export let deck: DeckRecord;
  export let catalog: ReadonlyMap<number, DeckBuilderCardView>;
  export let ruleset: PinnedDeckRuleset;
  export let ownership: CardOwnership = unlimitedCardOwnership();
  export let copies: ReadonlyMap<number, number> | null = null;
  export let selectedCode: number | null = null;
  export let picked: PickedCard | null = null;
  export let onselect: (
    card: DeckBuilderCardView | null,
    code: number,
  ) => void = () => undefined;
  export let ondragcard: (
    code: number,
    zone: DeckZone,
    index: number,
    event: DragEvent,
  ) => void = () => undefined;
  export let ondragcancel: () => void = () => undefined;
  export let onreorderdrop: (zone: DeckZone, toIndex: number) => void = () =>
    undefined;
  export let ondropzone: (zone: DeckZone) => void = () => undefined;
  export let ontap:
    ((code: number, zone: DeckZone, index: number) => void) | null = null;
  export let ondoubleclick:
    ((code: number, zone: DeckZone, index: number) => void) | null = null;
  export let onhovercard: (code: number) => void = () => undefined;
  export let onhoverend: () => void = () => undefined;
  export let oncontextremove: (
    code: number,
    zone: DeckZone,
    index: number,
    request: {
      readonly anchor: HTMLElement;
      readonly x: number;
      readonly y: number;
    },
  ) => void = () => undefined;
  /* Its own pane below the breakpoint: the stage scrolls it, not an inner box. */
  export let filled = false;

  const DECK_ZONES = ["main", "extra", "side"] as const;

  let collapsedZones = { main: false, extra: false, side: true };
  $: totalCopies = copies ?? countCopies(deck);
  $: mainIssues = issuesForZone("main", deck);
  $: extraIssues = issuesForZone("extra", deck);
  $: sideIssues = issuesForZone("side", deck);
  $: mainDropAllowed = canDrop("main", picked, catalog);
  $: extraDropAllowed = canDrop("extra", picked, catalog);
  $: sideDropAllowed = canDrop("side", picked, catalog);
  $: mainReorderActive = picked?.source === "main";
  $: extraReorderActive = picked?.source === "extra";
  $: sideReorderActive = picked?.source === "side";

  function canDrop(
    zone: DeckZone,
    active: PickedCard | null,
    cards: ReadonlyMap<number, DeckBuilderCardView>,
  ): boolean {
    if (active === null) return false;
    if (active.source === zone) return true;
    const card = cards.get(active.code);
    if (card === undefined) return false;
    /* The catalog can seed the sideboard directly; a side card only ever
       returns to the zone it belongs in. */
    if (active.source === "catalog")
      return zone === card.canonicalZone || zone === "side";
    if (active.source === "side") return zone === card.canonicalZone;
    return zone === "side";
  }

  async function dropAndRestoreFocus(zone: DeckZone): Promise<void> {
    ondropzone(zone);
    await tick();
    document.getElementById(`${zone}-heading`)?.focus();
  }

  function zonesForIssue(
    issue: DeckValidationIssue,
    value: DeckRecord,
  ): readonly DeckZone[] {
    if (issue.zone !== undefined) return [issue.zone];
    const { cardCode } = issue;
    if (cardCode === undefined) return ["main"];
    return DECK_ZONES.filter((zone) => value[zone].includes(cardCode));
  }

  function issuesForZone(
    zone: DeckZone,
    value: DeckRecord,
  ): readonly DeckValidationIssue[] {
    return value.validation.issues.filter((issue) =>
      zonesForIssue(issue, value).includes(zone),
    );
  }

  function countCopies(value: DeckRecord): ReadonlyMap<number, number> {
    // eslint-disable-next-line svelte/prefer-svelte-reactivity -- immutable snapshot fallback when host omits copies
    const counts = new Map<number, number>();
    for (let i = 0; i < value.main.length; i++) {
      const code = value.main[i]!;
      counts.set(code, (counts.get(code) ?? 0) + 1);
    }
    for (let i = 0; i < value.extra.length; i++) {
      const code = value.extra[i]!;
      counts.set(code, (counts.get(code) ?? 0) + 1);
    }
    for (let i = 0; i < value.side.length; i++) {
      const code = value.side[i]!;
      counts.set(code, (counts.get(code) ?? 0) + 1);
    }
    return counts;
  }
</script>

<section
  class="workspace ui-glass-panel ui-chamfer"
  class:filled
  aria-label="Deck workspace"
  data-cy="deck-workspace"
>
  <DeckZoneGrid
    {images}
    zone="main"
    label="Main Deck"
    codes={deck.main}
    plan={mainDeckGridPlan(deck.main.length)}
    {catalog}
    {ruleset}
    {totalCopies}
    {ownership}
    {selectedCode}
    dropAllowed={mainDropAllowed}
    dragActive={picked !== null}
    {onselect}
    {ondragcard}
    {ondragcancel}
    {ontap}
    {ondoubleclick}
    {onreorderdrop}
    reorderActive={mainReorderActive}
    ondropzone={(zone) => void dropAndRestoreFocus(zone)}
    {onhovercard}
    {onhoverend}
    {oncontextremove}
    issues={mainIssues}
    collapsed={collapsedZones.main}
    ontogglecollapse={() =>
      (collapsedZones = { ...collapsedZones, main: !collapsedZones.main })}
  />
  <DeckZoneGrid
    {images}
    zone="extra"
    label="Extra Deck"
    codes={deck.extra}
    plan={FIFTEEN_CARD_GRID}
    {catalog}
    {ruleset}
    {totalCopies}
    {ownership}
    {selectedCode}
    dropAllowed={extraDropAllowed}
    dragActive={picked !== null}
    {onselect}
    {ondragcard}
    {ondragcancel}
    {ontap}
    {ondoubleclick}
    {onreorderdrop}
    reorderActive={extraReorderActive}
    ondropzone={(zone) => void dropAndRestoreFocus(zone)}
    {onhovercard}
    {onhoverend}
    {oncontextremove}
    issues={extraIssues}
    collapsed={collapsedZones.extra}
    ontogglecollapse={() =>
      (collapsedZones = { ...collapsedZones, extra: !collapsedZones.extra })}
  />
  <DeckZoneGrid
    {images}
    zone="side"
    label="Side Deck"
    codes={deck.side}
    plan={FIFTEEN_CARD_GRID}
    {catalog}
    {ruleset}
    {totalCopies}
    {ownership}
    {selectedCode}
    dropAllowed={sideDropAllowed}
    dragActive={picked !== null}
    {onselect}
    {ondragcard}
    {ondragcancel}
    {ontap}
    {ondoubleclick}
    {onreorderdrop}
    reorderActive={sideReorderActive}
    ondropzone={(zone) => void dropAndRestoreFocus(zone)}
    {onhovercard}
    {onhoverend}
    {oncontextremove}
    issues={sideIssues}
    collapsed={collapsedZones.side}
    ontogglecollapse={() =>
      (collapsedZones = { ...collapsedZones, side: !collapsedZones.side })}
  />
</section>

<style>
  .workspace {
    display: flex;
    flex-direction: column;
    gap: 0.75rem;
    min-width: 0;
    height: 100%;
    min-height: 0;
    overflow-y: auto;
    scrollbar-gutter: stable;
    padding: 1rem;
  }

  .workspace.filled {
    height: auto;
    overflow-y: visible;
    scrollbar-gutter: auto;
  }
</style>
