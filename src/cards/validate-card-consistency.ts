import type { CardDefinition } from "./contracts.ts";

const RACE_PATTERN = /^(0|[1-9][0-9]*)$/;

function invalid(): never {
  throw new Error("CARDS_INVALID_DEFINITION");
}

function isNonNegativeSafeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function validateCardDefinition(item: unknown): CardDefinition {
  if (item === null || typeof item !== "object" || Array.isArray(item))
    invalid();
  const row = item as Record<string, unknown>;
  const code = row.code;
  if (typeof code !== "number" || !Number.isSafeInteger(code) || code < 1)
    invalid();
  const race = row.race;
  if (typeof race !== "string" || !RACE_PATTERN.test(race)) invalid();
  if (
    !isNonNegativeSafeInteger(row.alias) ||
    !isNonNegativeSafeInteger(row.type) ||
    !isNonNegativeSafeInteger(row.level) ||
    !isNonNegativeSafeInteger(row.attribute) ||
    typeof row.attack !== "number" ||
    !Number.isSafeInteger(row.attack) ||
    typeof row.defense !== "number" ||
    !Number.isSafeInteger(row.defense) ||
    !isNonNegativeSafeInteger(row.lscale) ||
    !isNonNegativeSafeInteger(row.rscale) ||
    !isNonNegativeSafeInteger(row.linkMarker) ||
    !isNonNegativeSafeInteger(row.scope) ||
    typeof row.name !== "string" ||
    typeof row.description !== "string"
  )
    invalid();
  const setcodes = row.setcodes;
  if (!Array.isArray(setcodes)) invalid();
  for (let i = 0; i < setcodes.length; i++) {
    if (!(i in setcodes) || !isNonNegativeSafeInteger(setcodes[i])) invalid();
  }
  const strings = row.strings;
  if (!Array.isArray(strings)) invalid();
  for (let i = 0; i < strings.length; i++) {
    if (!(i in strings) || typeof strings[i] !== "string") invalid();
  }
  const images = row.images;
  if (images === null || typeof images !== "object" || Array.isArray(images))
    invalid();
  const imageRecord = images as Record<string, unknown>;
  for (const variant of ["full", "cropped"] as const) {
    const image = imageRecord[variant];
    if (image === null || typeof image !== "object" || Array.isArray(image))
      invalid();
    const entry = image as Record<string, unknown>;
    if (
      entry.code !== code ||
      entry.variant !== variant ||
      Object.keys(entry).length !== 2
    )
      invalid();
  }
  return item as CardDefinition;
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
    sameList(left.setcodes, right.setcodes) &&
    sameList(left.strings, right.strings)
  );
}

function indexValidatedCards(
  definitions: readonly CardDefinition[],
): Map<number, CardDefinition> {
  if (!Array.isArray(definitions)) invalid();
  const byCode = new Map<number, CardDefinition>();
  for (let i = 0; i < definitions.length; i++) {
    if (!(i in definitions)) invalid();
    const definition = validateCardDefinition(definitions[i]);
    const previous = byCode.get(definition.code);
    if (previous !== undefined && !sameCardDefinition(previous, definition))
      invalid();
    byCode.set(definition.code, definition);
  }
  return byCode;
}

export function validateCardConsistency(
  chapter: readonly CardDefinition[],
  runtime: readonly CardDefinition[],
): void {
  const expected = indexValidatedCards(runtime);
  if (!Array.isArray(chapter)) invalid();
  const seen = new Map<number, CardDefinition>();
  for (let i = 0; i < chapter.length; i++) {
    if (!(i in chapter)) invalid();
    const definition = validateCardDefinition(chapter[i]);
    const previous = seen.get(definition.code);
    if (previous !== undefined && !sameCardDefinition(previous, definition))
      invalid();
    seen.set(definition.code, definition);
    if (!sameCardDefinition(definition, expected.get(definition.code)))
      invalid();
  }
}
