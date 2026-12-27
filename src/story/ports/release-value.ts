export function invalid(): never {
  throw new Error("STORY_RELEASE_INVALID");
}
export function record(
  value: unknown,
  keys: readonly string[],
): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    invalid();
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) invalid();
  const ownKeys = Reflect.ownKeys(value);
  const expectedLength = keys.length;
  if (ownKeys.length !== expectedLength) invalid();
  const obj = value as Record<string, unknown>;
  let inOrder = true;
  for (let i = 0; i < expectedLength; i++) {
    if (ownKeys[i] !== keys[i]) {
      inOrder = false;
      break;
    }
  }
  if (!inOrder) {
    if (expectedLength <= 8) {
      for (let i = 0; i < expectedLength; i++) {
        const key = ownKeys[i];
        if (typeof key !== "string" || !keys.includes(key)) invalid();
      }
    } else {
      const keySet = new Set(keys);
      for (let i = 0; i < expectedLength; i++) {
        const key = ownKeys[i];
        if (typeof key !== "string" || !keySet.has(key)) invalid();
      }
    }
  }
  for (let i = 0; i < expectedLength; i++) {
    const descriptor = Object.getOwnPropertyDescriptor(obj, keys[i]!);
    if (
      descriptor === undefined ||
      !descriptor.enumerable ||
      !("value" in descriptor)
    )
      invalid();
  }
  return obj;
}
export function text(value: unknown, max = 512, empty = false): string {
  if (typeof value !== "string") invalid();
  const len = value.length;
  if (len > max) invalid();
  if (!empty) {
    if (len === 0) invalid();
    const first = value.charCodeAt(0);
    if ((first <= 32 || first >= 127) && value.trim().length === 0) invalid();
  }
  for (let i = 0; i < len; i++) {
    const n = value.charCodeAt(i);
    if (n < 32) {
      if (n !== 9 && n !== 10 && n !== 13) invalid();
    } else if (n === 127) {
      invalid();
    } else if (n >= 0xd800 && n <= 0xdfff) {
      if (
        n <= 0xdbff &&
        i + 1 < len &&
        value.charCodeAt(i + 1) >= 0xdc00 &&
        value.charCodeAt(i + 1) <= 0xdfff
      ) {
        i += 1;
      } else {
        invalid();
      }
    }
  }
  return value;
}
export function integer(
  value: unknown,
  min = 0,
  max = Number.MAX_SAFE_INTEGER,
): number {
  if (
    typeof value !== "number" ||
    !Number.isSafeInteger(value) ||
    value < min ||
    value > max
  )
    invalid();
  return value;
}
export function literal<T extends string | number | null>(
  value: unknown,
  ...allowed: readonly T[]
): T {
  if (!allowed.includes(value as T)) invalid();
  return value as T;
}
export function array<T>(
  value: unknown,
  parse: (item: unknown) => T,
  max = 50000,
): readonly T[] {
  if (!Array.isArray(value) || value.length > max) invalid();
  const len = value.length;
  const out = new Array<T>(len);
  for (let i = 0; i < len; i++) {
    if (!(i in value)) invalid();
    out[i] = parse(value[i]);
  }
  return Object.freeze(out);
}
export function unique<T>(
  items: readonly T[],
  key: (item: T) => string | number,
): void {
  const seen = new Set<string | number>();
  for (let i = 0; i < items.length; i++) {
    const k = key(items[i]!);
    if (seen.has(k)) invalid();
    seen.add(k);
  }
}
export function freeze<T>(value: T): T {
  if (value !== null && typeof value === "object") {
    if (Array.isArray(value)) {
      for (let i = 0; i < value.length; i++) {
        const item = value[i];
        if (item !== null && typeof item === "object") freeze(item);
      }
    } else {
      for (const key in value) {
        if (!Object.hasOwn(value, key)) continue;
        const child = (value as Record<string, unknown>)[key];
        if (child !== null && typeof child === "object") freeze(child);
      }
    }
    Object.freeze(value);
  }
  return value;
}
/** Stable semantic equality ignores object insertion order, not array order. */
export function semanticJson(value: unknown): string {
  if (value === undefined) return "undefined";
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(semanticJson).join(",")}]`;
  return `{${Object.entries(value)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([key, item]) => `${JSON.stringify(key)}:${semanticJson(item)}`)
    .join(",")}}`;
}
