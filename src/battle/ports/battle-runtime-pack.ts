import type {
  BattleRuntimeCard,
  BattleRuntimeInput,
} from "./battle-runtime-source.ts";
import {
  BASE_HEADER_BYTES,
  CARD_STRIDE_BYTES,
  MODE_HEADER_BYTES,
  MODE_MAGIC,
  PACKED_MAGIC,
  PACKED_VERSION,
  SCRIPT_STRIDE_BYTES,
  TEXT_STRIDE_BYTES,
  align4,
  align8,
  type PackedBattleRuntimeEnvelope,
  type PackedInitializeWireCommand,
} from "./battle-runtime-unpack.ts";

const ENCODER = new TextEncoder();

interface CachedBaseBlob {
  readonly texts: BattleRuntimeInput["texts"];
  readonly scripts: BattleRuntimeInput["scripts"];
  readonly requiredScripts: BattleRuntimeInput["requiredScripts"];
  readonly strings: BattleRuntimeInput["strings"];
  readonly bytes: Uint8Array;
}

interface CachedModeBlob {
  readonly allowedCardCodes: BattleRuntimeInput["allowedCardCodes"];
  readonly bytes: Uint8Array;
}

const PACKED_BASE_CACHE = new WeakMap<
  readonly BattleRuntimeCard[],
  CachedBaseBlob
>();
const PACKED_MODE_CACHE = new WeakMap<
  BattleRuntimeInput["ruleset"],
  CachedModeBlob
>();

function fitsUint32(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0 && value <= 0xffff_ffff;
}

function fitsInt32(value: number): boolean {
  return (
    Number.isSafeInteger(value) && value >= -0x8000_0000 && value <= 0x7fff_ffff
  );
}

function canPackBase(input: BattleRuntimeInput): boolean {
  for (let i = 0; i < input.cards.length; i += 1) {
    const c = input.cards[i]!;
    if (
      !fitsUint32(Number(c.code)) ||
      !fitsUint32(c.alias) ||
      !fitsUint32(c.type) ||
      !fitsUint32(c.level) ||
      !fitsUint32(c.attribute) ||
      !fitsInt32(c.attack) ||
      !fitsInt32(c.defense) ||
      !fitsUint32(c.lscale) ||
      !fitsUint32(c.rscale) ||
      !fitsUint32(c.linkMarker)
    ) {
      return false;
    }
    for (let j = 0; j < c.setcodes.length; j += 1) {
      if (!fitsUint32(c.setcodes[j]!)) return false;
    }
  }
  for (let i = 0; i < input.texts.length; i += 1) {
    if (!fitsUint32(Number(input.texts[i]!.code))) return false;
  }
  return true;
}

function canPackMode(input: BattleRuntimeInput): boolean {
  for (let i = 0; i < input.allowedCardCodes.length; i += 1) {
    if (!fitsUint32(Number(input.allowedCardCodes[i]!))) return false;
  }
  for (let i = 0; i < input.ruleset.quantityByCode.length; i += 1) {
    if (!fitsUint32(Number(input.ruleset.quantityByCode[i]![0]))) return false;
  }
  return true;
}

function buildBaseBlob(input: BattleRuntimeInput): Uint8Array | null {
  const cached = PACKED_BASE_CACHE.get(input.cards);
  if (
    cached !== undefined &&
    cached.texts === input.texts &&
    cached.scripts === input.scripts &&
    cached.requiredScripts === input.requiredScripts &&
    cached.strings === input.strings
  ) {
    return cached.bytes;
  }
  if (!canPackBase(input)) return null;

  const cardCount = input.cards.length;
  const textCount = input.texts.length;
  const scriptCount = input.scripts.length;

  let totalSetcodes = 0;
  for (let i = 0; i < cardCount; i += 1) {
    totalSetcodes += input.cards[i]!.setcodes.length;
  }

  let totalTextStrings = 0;
  let charTotal = 0;
  for (let i = 0; i < textCount; i += 1) {
    const t = input.texts[i]!;
    charTotal += t.name.length + t.description.length;
    totalTextStrings += t.strings.length;
    for (let j = 0; j < t.strings.length; j += 1) {
      charTotal += t.strings[j]!.length;
    }
  }
  for (let i = 0; i < scriptCount; i += 1) {
    charTotal += input.scripts[i]!.source.length;
  }

  const scriptNamesBytes =
    scriptCount === 0
      ? new Uint8Array(0)
      : ENCODER.encode(input.scripts.map(({ name }) => name).join("\n"));
  const stringsJsonBytes = ENCODER.encode(JSON.stringify(input.strings));

  const cardsOffset = align8(BASE_HEADER_BYTES);
  const setcodesOffset = cardsOffset + cardCount * CARD_STRIDE_BYTES;
  const textsOffset = setcodesOffset + totalSetcodes * 4;
  const textStringsOffset = textsOffset + textCount * TEXT_STRIDE_BYTES;
  const scriptsOffset = textStringsOffset + totalTextStrings * 8;
  const scriptNamesOffset = scriptsOffset + scriptCount * SCRIPT_STRIDE_BYTES;
  const stringsJsonOffset =
    scriptNamesOffset + align4(scriptNamesBytes.byteLength);
  const utf8OffsetInPack =
    stringsJsonOffset + align4(stringsJsonBytes.byteLength);

  const initialCapacity = align4(
    utf8OffsetInPack + charTotal + (charTotal >> 4) + 65_536,
  );
  let out = new Uint8Array(initialCapacity);
  let view = new DataView(out.buffer);
  let utf8Cursor = 0;

  const ensureUtf8Space = (maxAdditionalBytes: number): void => {
    const needed = utf8OffsetInPack + utf8Cursor + maxAdditionalBytes + 4;
    if (needed <= out.byteLength) return;
    const grown = new Uint8Array(
      align4(Math.max(needed, Math.ceil(out.byteLength * 1.5))),
    );
    grown.set(out.subarray(0, utf8OffsetInPack + utf8Cursor));
    out = grown;
    view = new DataView(out.buffer);
  };

  let lastOff = 0;
  let lastLen = 0;
  const appendUtf8 = (text: string): void => {
    const len = text.length;
    if (len === 0) {
      lastOff = utf8Cursor;
      lastLen = 0;
      return;
    }
    ensureUtf8Space(len * 3);
    const start = utf8Cursor;
    const dst = utf8OffsetInPack + start;
    if (len <= 64) {
      let writePos = dst;
      let ascii = true;
      for (let k = 0; k < len; k += 1) {
        const code = text.charCodeAt(k);
        if (code >= 0x80) {
          ascii = false;
          break;
        }
        out[writePos++] = code;
      }
      if (ascii) {
        utf8Cursor = start + len;
        lastOff = start;
        lastLen = len;
        return;
      }
    }
    const { written } = ENCODER.encodeInto(text, out.subarray(dst));
    utf8Cursor = start + written;
    lastOff = start;
    lastLen = written;
  };

  let setcodeCursor = 0;
  for (let i = 0; i < cardCount; i += 1) {
    const c = input.cards[i]!;
    const base = cardsOffset + i * CARD_STRIDE_BYTES;
    view.setBigUint64(base, BigInt(c.race), true);
    view.setUint32(base + 8, Number(c.code), true);
    view.setUint32(base + 12, c.alias, true);
    view.setUint32(base + 16, c.type, true);
    view.setUint32(base + 20, c.level, true);
    view.setUint32(base + 24, c.attribute, true);
    view.setInt32(base + 28, c.attack, true);
    view.setInt32(base + 32, c.defense, true);
    view.setUint32(base + 36, c.lscale, true);
    view.setUint32(base + 40, c.rscale, true);
    view.setUint32(base + 44, c.linkMarker, true);
    view.setUint32(base + 48, setcodeCursor, true);
    view.setUint32(base + 52, c.setcodes.length, true);
    for (let j = 0; j < c.setcodes.length; j += 1) {
      view.setUint32(setcodesOffset + setcodeCursor * 4, c.setcodes[j]!, true);
      setcodeCursor += 1;
    }
  }

  out.set(scriptNamesBytes, scriptNamesOffset);
  out.set(stringsJsonBytes, stringsJsonOffset);

  let textStringCursor = 0;
  for (let i = 0; i < textCount; i += 1) {
    const t = input.texts[i]!;
    appendUtf8(t.name);
    const nameOff = lastOff;
    const nameLen = lastLen;
    appendUtf8(t.description);
    const descOff = lastOff;
    const descLen = lastLen;
    const stringsStart = textStringCursor;
    for (let j = 0; j < t.strings.length; j += 1) {
      appendUtf8(t.strings[j]!);
      const sBase = textStringsOffset + textStringCursor * 8;
      view.setUint32(sBase, lastOff, true);
      view.setUint32(sBase + 4, lastLen, true);
      textStringCursor += 1;
    }
    const base = textsOffset + i * TEXT_STRIDE_BYTES;
    view.setUint32(base, Number(t.code), true);
    view.setUint32(base + 4, nameOff, true);
    view.setUint32(base + 8, nameLen, true);
    view.setUint32(base + 12, descOff, true);
    view.setUint32(base + 16, descLen, true);
    view.setUint32(base + 20, stringsStart, true);
    view.setUint32(base + 24, t.strings.length, true);
  }

  for (let i = 0; i < scriptCount; i += 1) {
    appendUtf8(input.scripts[i]!.source);
    const base = scriptsOffset + i * SCRIPT_STRIDE_BYTES;
    view.setUint32(base, lastOff, true);
    view.setUint32(base + 4, lastLen, true);
  }

  view.setUint32(0, PACKED_MAGIC, true);
  view.setUint32(4, PACKED_VERSION, true);
  view.setUint32(8, cardCount, true);
  view.setUint32(12, totalSetcodes, true);
  view.setUint32(16, textCount, true);
  view.setUint32(20, totalTextStrings, true);
  view.setUint32(24, scriptCount, true);
  view.setUint32(28, input.requiredScripts.globals.length, true);
  view.setUint32(32, scriptNamesBytes.byteLength, true);
  view.setUint32(36, stringsJsonBytes.byteLength, true);
  view.setUint32(40, utf8Cursor, true);

  const finalBytes = out.subarray(0, align4(utf8OffsetInPack + utf8Cursor));
  PACKED_BASE_CACHE.set(input.cards, {
    texts: input.texts,
    scripts: input.scripts,
    requiredScripts: input.requiredScripts,
    strings: input.strings,
    bytes: finalBytes,
  });
  return finalBytes;
}

function buildModeBlob(input: BattleRuntimeInput): Uint8Array | null {
  const cached = PACKED_MODE_CACHE.get(input.ruleset);
  if (
    cached !== undefined &&
    cached.allowedCardCodes === input.allowedCardCodes
  ) {
    return cached.bytes;
  }
  if (!canPackMode(input)) return null;

  const allowedCount = input.allowedCardCodes.length;
  const limitCount = input.ruleset.quantityByCode.length;
  const metaJsonBytes = ENCODER.encode(
    JSON.stringify({
      id: input.ruleset.id,
      revision: input.ruleset.revision,
    }),
  );

  const allowedOffset = MODE_HEADER_BYTES;
  const limitCodesOffset = allowedOffset + allowedCount * 4;
  const limitValuesOffset = limitCodesOffset + limitCount * 4;
  const metaOffset = limitValuesOffset + align4(limitCount);
  const totalModeBytes = align4(metaOffset + metaJsonBytes.byteLength);

  const out = new Uint8Array(totalModeBytes);
  const view = new DataView(out.buffer);
  view.setUint32(0, MODE_MAGIC, true);
  view.setUint32(4, allowedCount, true);
  view.setUint32(8, limitCount, true);
  view.setUint32(12, metaJsonBytes.byteLength, true);

  for (let i = 0; i < allowedCount; i += 1) {
    view.setUint32(
      allowedOffset + i * 4,
      Number(input.allowedCardCodes[i]!),
      true,
    );
  }
  for (let i = 0; i < limitCount; i += 1) {
    const [code, qty] = input.ruleset.quantityByCode[i]!;
    view.setUint32(limitCodesOffset + i * 4, Number(code), true);
    out[limitValuesOffset + i] = qty;
  }
  out.set(metaJsonBytes, metaOffset);

  PACKED_MODE_CACHE.set(input.ruleset, {
    allowedCardCodes: input.allowedCardCodes,
    bytes: out,
  });
  return out;
}

/** Pre-packs and caches the immutable base and mode blobs so subsequent Worker boots only memcpy. */
export function warmPackedBattleRuntime(input: BattleRuntimeInput): void {
  buildBaseBlob(input);
  buildModeBlob(input);
}

/**
 * Packs a validated `BattleRuntimeInput` into a zero-copy transferable wire
 * envelope (`[wasmBinary, packedRuntime]`). Returns `null` only if a synthetic
 * test input contains integer fields outside 32-bit bounds.
 */
export function packBattleRuntimeForTransfer(input: BattleRuntimeInput): {
  readonly command: PackedInitializeWireCommand;
  readonly transfer: Transferable[];
} | null {
  const baseBytes = buildBaseBlob(input);
  if (baseBytes === null) return null;
  const modeBytes = buildModeBlob(input);
  if (modeBytes === null) return null;

  const combined = new Uint8Array(baseBytes.byteLength + modeBytes.byteLength);
  combined.set(baseBytes, 0);
  combined.set(modeBytes, baseBytes.byteLength);

  const envelope: PackedBattleRuntimeEnvelope = {
    schemaVersion: 1,
    snapshotId: input.snapshotId,
    coreVersion: [input.coreVersion[0], input.coreVersion[1]],
    revisions: {
      babelCdb: input.revisions.babelCdb,
      cardScripts: input.revisions.cardScripts,
    },
    wasmBinary: input.wasmBinary,
    packedRuntime: combined.buffer,
  };
  return {
    command: { type: "initialize", runtime: envelope },
    transfer: [input.wasmBinary, combined.buffer],
  };
}
