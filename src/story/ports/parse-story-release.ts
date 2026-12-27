import type { ChapterModule } from "../../modules/index.ts";
import { isChapterModule, validateCommerce } from "../../modules/index.ts";
import { cardCode, type CardCode } from "../../cards/index.ts";
import type { StoryRarity, StoryRelease, StorySet } from "./story-release.ts";
import { parseStoryDocument } from "./story-document.ts";
import {
  array,
  freeze,
  integer,
  invalid,
  literal,
  record,
  semanticJson,
  text,
  unique,
} from "./release-value.ts";

const RELEASE_KEYS = ["revision", "chapters"] as const;
const SET_KEYS = ["id", "name", "releaseYear", "cards"] as const;
const SET_CARD_KEYS = [
  "code",
  "name",
  "rarity",
  "printingCode",
  "sourceRarity",
  "sourceRarityCode",
] as const;
const DECK_KEYS = ["id", "name", "main", "extra", "side"] as const;
const OPPONENT_KEYS = ["id", "name", "line", "deckId", "policyId"] as const;
const DEFAULTS_KEYS = ["starterDeckId", "opponentId"] as const;
const STORY_RARITIES: ReadonlySet<string> = new Set<StoryRarity>([
  "common",
  "rare",
  "super-rare",
  "ultra-rare",
  "secret-rare",
  "ultimate-rare",
  "ghost-rare",
]);

function code(value: unknown) {
  return cardCode(integer(value, 1));
}
function set(value: unknown): StorySet {
  const r = record(value, SET_KEYS);
  const seen = new Set<string>();
  const cards = array(r.cards, (item) => {
    const c = record(item, SET_CARD_KEYS);
    const rarity = c.rarity;
    if (typeof rarity !== "string" || !STORY_RARITIES.has(rarity)) invalid();
    const parsedCode = code(c.code);
    const name = text(c.name);
    const printingCode = text(c.printingCode);
    const sourceRarity = text(c.sourceRarity);
    const sourceRarityCode = text(c.sourceRarityCode, 64, true);
    const key = `${parsedCode}:${printingCode}:${sourceRarity}:${sourceRarityCode}`;
    if (seen.has(key)) invalid();
    seen.add(key);
    return Object.freeze({
      code: parsedCode,
      name,
      rarity: rarity as StoryRarity,
      printingCode,
      sourceRarity,
      sourceRarityCode,
    });
  });
  if (cards.length === 0) invalid();
  return {
    id: text(r.id),
    name: text(r.name),
    releaseYear: integer(r.releaseYear, 1, 9999),
    cards,
  };
}
function chapter(value: unknown): StoryRelease["chapters"][number] {
  const keys = [
    "id",
    "document",
    "cardCodes",
    "sets",
    "decks",
    "opponents",
    "defaults",
  ];
  if (typeof value === "object" && value !== null) {
    if (Object.hasOwn(value, "commerce")) keys.push("commerce");
    if (Object.hasOwn(value, "shopId")) keys.push("shopId");
    if (Object.hasOwn(value, "module")) keys.push("module");
  }
  const r = record(value, keys);
  if (r.module !== undefined && !isChapterModule(r.module)) invalid();
  let matchingShop:
    | NonNullable<StoryRelease["chapters"][number]["commerce"]>["shops"][number]
    | undefined;
  if (r.commerce !== undefined) {
    if (!validateCommerce(r.commerce) || typeof r.shopId !== "string")
      invalid();
    matchingShop = r.commerce.shops.find((shop) => shop.id === r.shopId);
    if (matchingShop === undefined) invalid();
  }
  if (r.shopId !== undefined && r.commerce === undefined) invalid();
  const cardCodes = array(r.cardCodes, code);
  unique(cardCodes, (c) => c);
  const sets = array(r.sets, set);
  const setIds = new Set<string>();
  for (let i = 0; i < sets.length; i++) {
    const setId = sets[i]!.id;
    if (setIds.has(setId)) invalid();
    setIds.add(setId);
  }
  const commerce = r.commerce;
  if (commerce !== undefined && matchingShop !== undefined) {
    const boosterSetById = new Map<string, string>();
    for (let i = 0; i < commerce.boosters.length; i++) {
      const product = commerce.boosters[i]!;
      boosterSetById.set(product.id, product.setId);
    }
    for (let i = 0; i < matchingShop.offers.length; i++) {
      const targetSetId = boosterSetById.get(matchingShop.offers[i]!.boosterId);
      if (targetSetId === undefined || !setIds.has(targetSetId)) invalid();
    }
  }
  const decks = array(r.decks, (item) => {
    const d = record(item, DECK_KEYS);
    return {
      id: text(d.id),
      name: text(d.name),
      main: array(d.main, code, 60),
      extra: array(d.extra, code, 15),
      side: array(d.side, code, 15),
    };
  });
  unique(decks, (d) => d.id);
  for (let i = 0; i < decks.length; i++)
    if (decks[i]!.main.length < 40) invalid();
  const opponents = array(r.opponents, (item) => {
    const o = record(item, OPPONENT_KEYS);
    return {
      id: text(o.id),
      name: text(o.name),
      line: text(o.line),
      deckId: text(o.deckId),
      policyId: literal(o.policyId, "basic"),
    };
  });
  unique(opponents, (o) => o.id);
  const d = record(r.defaults, DEFAULTS_KEYS);
  return {
    id: text(r.id),
    ...(r.module === undefined
      ? {}
      : {
          module: r.module as ChapterModule,
        }),
    ...(r.commerce === undefined
      ? {}
      : { commerce: r.commerce, shopId: text(r.shopId) }),
    document: r.document === null ? null : parseStoryDocument(r.document),
    cardCodes,
    sets,
    decks,
    opponents,
    defaults: {
      starterDeckId: text(d.starterDeckId),
      opponentId: text(d.opponentId),
    },
  };
}
export function parseStoryRelease(value: unknown): StoryRelease {
  try {
    const r = record(value, RELEASE_KEYS);
    const chapters = [...array(r.chapters, chapter, 99)].sort((a, b) =>
      a.id < b.id ? -1 : a.id > b.id ? 1 : 0,
    );
    unique(chapters, (c) => c.id);
    if (chapters.length === 0) invalid();
    const release = { revision: integer(r.revision, 1), chapters };
    const cards = new Set<CardCode>();
    const sets = new Map<string, StorySet>();
    const decks = new Map<
      string,
      StoryRelease["chapters"][number]["decks"][number]
    >();
    const opponents = new Map<
      string,
      StoryRelease["chapters"][number]["opponents"][number]
    >();
    for (let i = 0; i < chapters.length; i++) {
      const current = chapters[i]!;
      for (let j = 0; j < current.cardCodes.length; j++)
        cards.add(current.cardCodes[j]!);
      addDefinitions(sets, current.sets);
      addDefinitions(decks, current.decks);
      addDefinitions(opponents, current.opponents);
    }
    for (const s of sets.values()) {
      for (let i = 0; i < s.cards.length; i++) {
        if (!cards.has(s.cards[i]!.code)) invalid();
      }
    }
    for (const d of decks.values()) {
      for (let i = 0; i < d.main.length; i++)
        if (!cards.has(d.main[i] as CardCode)) invalid();
      for (let i = 0; i < d.extra.length; i++)
        if (!cards.has(d.extra[i] as CardCode)) invalid();
      for (let i = 0; i < d.side.length; i++)
        if (!cards.has(d.side[i] as CardCode)) invalid();
    }
    for (const o of opponents.values()) if (!decks.has(o.deckId)) invalid();
    for (let i = 0; i < chapters.length; i++) {
      const c = chapters[i]!;
      if (
        !decks.has(c.defaults.starterDeckId) ||
        !opponents.has(c.defaults.opponentId)
      )
        invalid();
    }
    return freeze(release);
  } catch {
    return invalid();
  }
}
function addDefinitions<T extends { readonly id: string }>(
  found: Map<string, T>,
  items: readonly T[],
): void {
  for (let i = 0; i < items.length; i++) {
    const item = items[i]!;
    const previous = found.get(item.id);
    if (previous && semanticJson(previous) !== semanticJson(item)) invalid();
    found.set(item.id, item);
  }
}
export function validateStoryRelease(release: StoryRelease): void {
  parseStoryRelease(release);
}
