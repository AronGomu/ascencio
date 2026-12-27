import { createCards, type CardDefinition } from "../cards/index.ts";
import {
  PROTOTYPE_RULESET,
  validatePublishedDecks,
} from "../decks/validation/index.ts";
import {
  validateStoryContinuity,
  validateStoryRelease,
  type StoryRelease,
} from "../story/ports/index.ts";
import {
  validateBattleRuntime,
  type BattleRuntimeCard,
  type BattleRuntimeInput,
} from "../battle/ports/index.ts";

export interface ReleaseValidationInput {
  readonly chapterCards: readonly CardDefinition[];
  readonly runtimeCards: readonly CardDefinition[];
  readonly story: StoryRelease;
  readonly runtime: BattleRuntimeInput;
  readonly previousStory: StoryRelease | null;
}

export interface VerifiedPublishCandidate {
  readonly schemaVersion: 1;
  readonly manifestVersion: string;
  readonly previousManifestVersion: string | null;
  readonly validation: "passed";
}

function sameList<T>(left: readonly T[], right: readonly T[]): boolean {
  if (left.length !== right.length) return false;
  for (let i = 0; i < left.length; i++) {
    if (left[i] !== right[i]) return false;
  }
  return true;
}

function sameCardDefinition(
  left: CardDefinition,
  right: CardDefinition | undefined,
): boolean {
  if (right === undefined) return false;
  if (left === right) return true;
  return (
    left.code === right.code &&
    left.alias === right.alias &&
    left.type === right.type &&
    left.level === right.level &&
    left.attribute === right.attribute &&
    left.race === right.race &&
    left.attack === right.attack &&
    left.defense === right.defense &&
    left.lscale === right.lscale &&
    left.rscale === right.rscale &&
    left.linkMarker === right.linkMarker &&
    left.scope === right.scope &&
    left.name === right.name &&
    left.description === right.description &&
    left.images.full.code === right.images.full.code &&
    left.images.full.variant === right.images.full.variant &&
    left.images.cropped.code === right.images.cropped.code &&
    left.images.cropped.variant === right.images.cropped.variant &&
    sameList(left.setcodes, right.setcodes) &&
    sameList(left.strings, right.strings)
  );
}

function sameRuntimeCard(
  definition: CardDefinition,
  runtime: BattleRuntimeCard,
): boolean {
  return (
    Object.keys(runtime).length === 12 &&
    definition.code === runtime.code &&
    definition.alias === runtime.alias &&
    definition.type === runtime.type &&
    definition.level === runtime.level &&
    definition.attribute === runtime.attribute &&
    definition.race === runtime.race &&
    definition.attack === runtime.attack &&
    definition.defense === runtime.defense &&
    definition.lscale === runtime.lscale &&
    definition.rscale === runtime.rscale &&
    definition.linkMarker === runtime.linkMarker &&
    sameList(definition.setcodes, runtime.setcodes)
  );
}

function sameRuntimeText(
  definition: CardDefinition,
  text: BattleRuntimeInput["texts"][number],
): boolean {
  return (
    Object.keys(text).length === 4 &&
    definition.code === text.code &&
    definition.name === text.name &&
    definition.description === text.description &&
    sameList(definition.strings, text.strings)
  );
}

export function validateReleaseData(input: ReleaseValidationInput): void {
  try {
    const runtimeCardIndex = createCards(input.runtimeCards);
    const cards = createCards(input.chapterCards);
    const chapterList = cards.all();
    for (let i = 0; i < chapterList.length; i++) {
      const definition = chapterList[i]!;
      if (
        !sameCardDefinition(definition, runtimeCardIndex.get(definition.code))
      )
        throw new Error("CARDS_INVALID_DEFINITION");
    }
    const chapterCodes = chapterList.map(({ code }) => Number(code));
    const storyCodeSet = new Set<number>();
    for (let i = 0; i < input.story.chapters.length; i++) {
      const codes = input.story.chapters[i]!.cardCodes;
      for (let j = 0; j < codes.length; j++) storyCodeSet.add(Number(codes[j]));
    }
    const storyCodes = [...storyCodeSet].sort((left, right) => left - right);
    const allowedCodes = input.runtime.allowedCardCodes.map(Number);
    if (
      !sameList(chapterCodes, storyCodes) ||
      !sameList(chapterCodes, allowedCodes)
    )
      throw new Error("CARDS_INVALID_DEFINITION");
    const runtimeCards = runtimeCardIndex.all();
    if (
      runtimeCards.length !== input.runtime.cards.length ||
      input.runtime.cards.length !== input.runtime.texts.length
    )
      throw new Error("CARDS_INVALID_DEFINITION");
    const texts = new Map<
      BattleRuntimeInput["texts"][number]["code"],
      BattleRuntimeInput["texts"][number]
    >();
    for (let i = 0; i < input.runtime.texts.length; i++) {
      const entry = input.runtime.texts[i]!;
      texts.set(entry.code, entry);
    }
    for (let i = 0; i < input.runtime.cards.length; i++) {
      const runtime = input.runtime.cards[i]!;
      const definition = runtimeCardIndex.get(runtime.code);
      const text = texts.get(runtime.code);
      if (
        definition === undefined ||
        text === undefined ||
        !sameRuntimeCard(definition, runtime) ||
        !sameRuntimeText(definition, text)
      )
        throw new Error("CARDS_INVALID_DEFINITION");
    }
    validatePublishedDecks(
      input.story.chapters.flatMap(({ decks }) => decks),
      cards,
      PROTOTYPE_RULESET,
    );
    validateStoryRelease(input.story);
    if (input.previousStory !== null)
      validateStoryContinuity(input.previousStory, input.story);
    validateBattleRuntime(input.runtime);
  } catch (cause) {
    throw new Error("CONTENT_SEMANTIC_INVALID", { cause });
  }
}
