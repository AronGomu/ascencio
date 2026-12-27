import { randomWords } from "../bot-improvement/session-fixtures.ts";
import { loadCriticalInputs } from "./critical-inputs.ts";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { build } from "esbuild";
import vm from "node:vm";
import { loadActiveDuelDependenciesNode } from "../../src/battle/worker/assets/active-duel-dependencies-node.ts";
import {
  buildRuntimeSnapshotManifest,
  verifyRuntimeSnapshotFiles,
} from "../../src/battle/worker/assets/runtime-snapshot-node.ts";
import type { ActiveDuelDependencies } from "../../src/battle/worker/assets/active-duel-dependencies.ts";
import type {
  BotConfiguration,
  BotInstance,
} from "../../src/battle/worker/bot/bot-contract.ts";
import { cardCode } from "../../src/battle/duel/contracts/ids.ts";
export interface Artifact {
  module: string;
  source: string;
  dependencies: { path: string; source: string }[];
  config: BotConfiguration;
}
export async function loadInputs(
  snapshot: string,
  codes: number[],
  bots: { module: string; config: BotConfiguration }[],
  critical = false,
) {
  const { manifest, dependencies } = critical
    ? await loadCriticalInputs(snapshot)
    : await (async () => {
        const manifest = await buildRuntimeSnapshotManifest(
          snapshot,
          path.resolve("vendor/ocgcore-wasm/0.1.2"),
        );
        await verifyRuntimeSnapshotFiles(manifest, snapshot);
        const dependencies = await loadActiveDuelDependenciesNode(
          snapshot,
          new Set(codes.map(cardCode)),
        );
        return { manifest, dependencies };
      })();
  const artifacts = await Promise.all(
    bots.map(async (bot) => {
      if (
        /^experiment:(native|wasm):(basic|generalist|random)$/.test(bot.module)
      )
        throw new Error(
          "Rust AI packages are retired. Use builtin:basic, builtin:generalist or builtin:random.",
        );
      const entry =
        bot.module === "builtin:basic" ||
        bot.module === "builtin:generalist" ||
        bot.module === "builtin:random"
          ? path.resolve(`assets/ai-bots/${bot.module.slice(8)}/ai/index.ts`)
          : bot.module;
      const built = await build({
        entryPoints: [entry],
        bundle: true,
        write: false,
        metafile: true,
        format: "esm",
        platform: "browser",
        target: "es2023",
        logLevel: "silent",
      });
      const source = built.outputFiles![0]!.text;
      if (/\bimport\s*\(/.test(source))
        throw new Error("Dynamic bot imports forbidden");
      const dependencies = await Promise.all(
        Object.keys(built.metafile!.inputs)
          .sort()
          .map(async (file) => ({
            path: path.resolve(file),
            source: await readFile(file, "utf8"),
          })),
      );
      return { ...bot, source, dependencies };
    }),
  );
  return { manifest, dependencies, artifacts };
}
// The built-in module has no game state at module scope; its factory creates
// a fresh policy instance. Cache its executable code exactly as the actual
// runtime does. External artifacts still receive a fresh VM realm per hook.
const basicFactories = new WeakMap<
  Artifact,
  { create: (config: BotConfiguration) => BotInstance }
>();
const randomFactories = new WeakMap<
  Artifact,
  (random?: () => number) => {
    create: (config: BotConfiguration) => BotInstance;
  }
>();

const bigintReplacer = (_key: string, value: unknown) =>
  typeof value === "bigint" ? { $bigint: String(value) } : value;

const cardJsonCache = new WeakMap<object, string>();
const cardsKeysJsonCache = new WeakMap<
  ReadonlyMap<unknown, unknown>,
  { size: number; json: string }
>();

function serializeCardValue(value: unknown): string {
  if (typeof value === "object" && value !== null) {
    const cached = cardJsonCache.get(value);
    if (cached !== undefined) return cached;
    const serialized = JSON.stringify(value, bigintReplacer);
    cardJsonCache.set(value, serialized);
    return serialized;
  }
  return JSON.stringify(value, bigintReplacer);
}

function serializeCardKeys(cards: ReadonlyMap<unknown, unknown>): string {
  const cached = cardsKeysJsonCache.get(cards);
  if (cached !== undefined && cached.size === cards.size) return cached.json;
  const json = JSON.stringify([...cards.keys()]);
  cardsKeysJsonCache.set(cards, { size: cards.size, json });
  return json;
}

const lazyCardsFactoryScript = new vm.Script(`"use strict";
(function createLazyCardsDependency(cardCount, hasCard, getCardJson, getAllKeysJson) {
  function reviveBigInt(_key, value) {
    return value && typeof value === "object" && "$bigint" in value
      ? BigInt(value.$bigint)
      : value;
  }
  function deepFreeze(value) {
    if (value === null || typeof value !== "object" || Object.isFrozen(value)) {
      return value;
    }
    if (Array.isArray(value)) {
      for (let i = 0; i < value.length; i += 1) deepFreeze(value[i]);
    } else {
      for (const key of Object.keys(value)) deepFreeze(value[key]);
    }
    return Object.freeze(value);
  }
  let hydrated = false;
  const misses = new Set();
  class LazyCardMap extends Map {
    #load(key) {
      if (super.has(key)) return super.get(key);
      if (misses.has(key)) return undefined;
      if (typeof key !== "number" && typeof key !== "string") return undefined;
      const raw = getCardJson(key);
      if (raw === undefined) {
        misses.add(key);
        return undefined;
      }
      const parsed = deepFreeze(JSON.parse(raw, reviveBigInt));
      super.set(key, parsed);
      return parsed;
    }
    #hydrate() {
      if (hydrated) return;
      hydrated = true;
      const keys = JSON.parse(getAllKeysJson());
      const preloaded = super.size > 0 ? new Map(super.entries()) : null;
      if (preloaded !== null) super.clear();
      for (let i = 0; i < keys.length; i += 1) {
        const key = keys[i];
        if (preloaded !== null && preloaded.has(key)) {
          super.set(key, preloaded.get(key));
        } else {
          this.#load(key);
        }
      }
    }
    get size() {
      return cardCount;
    }
    has(key) {
      if (super.has(key)) return true;
      if (misses.has(key)) return false;
      if (typeof key !== "number" && typeof key !== "string") return false;
      const present = hasCard(key);
      if (!present) misses.add(key);
      return present;
    }
    get(key) {
      return this.#load(key);
    }
    keys() {
      if (hydrated) return super.keys();
      return JSON.parse(getAllKeysJson()).values();
    }
    values() {
      this.#hydrate();
      return super.values();
    }
    entries() {
      this.#hydrate();
      return super.entries();
    }
    forEach(callbackFn, thisArg) {
      this.#hydrate();
      return super.forEach(callbackFn, thisArg);
    }
    [Symbol.iterator]() {
      this.#hydrate();
      return super[Symbol.iterator]();
    }
    set() {
      throw new TypeError("Card metadata map is read-only");
    }
    delete() {
      throw new TypeError("Card metadata map is read-only");
    }
    clear() {
      throw new TypeError("Card metadata map is read-only");
    }
  }
  const cards = Object.freeze(new LazyCardMap());
  return Object.freeze({ cards });
})`);

function createLazyVmCardsDependency(
  context: vm.Context,
  dependencies: ActiveDuelDependencies,
): Pick<ActiveDuelDependencies, "cards"> {
  const cards = dependencies.cards as ReadonlyMap<number | string, unknown>;
  const createDeps = lazyCardsFactoryScript.runInContext(context) as (
    cardCount: number,
    hasCard: (key: number | string) => boolean,
    getCardJson: (key: number | string) => string | undefined,
    getAllKeysJson: () => string,
  ) => Pick<ActiveDuelDependencies, "cards">;
  return createDeps(
    cards.size,
    (key) => {
      try {
        return cards.has(key);
      } catch {
        return false;
      }
    },
    (key) => {
      try {
        const value = cards.get(key);
        return value === undefined ? undefined : serializeCardValue(value);
      } catch {
        return undefined;
      }
    },
    () => {
      try {
        return serializeCardKeys(cards);
      } catch {
        return "[]";
      }
    },
  );
}

function createSeededRandom(seed?: number): () => number {
  if (seed === undefined) return Math.random;
  const next = randomWords(String(seed));
  return () => next() / 2 ** 32;
}

/** New collectible VM realm per instance prevents bundled module globals crossing games. */
export async function instantiate(
  artifact: Artifact,
  dependencies: ActiveDuelDependencies,
  seed?: number,
): Promise<BotInstance> {
  const cached = basicFactories.get(artifact);
  if (cached) return cached.create(artifact.config);
  const cachedRandom = randomFactories.get(artifact);
  if (cachedRandom)
    return cachedRandom(createSeededRandom(seed)).create(artifact.config);
  const context = vm.createContext(
    { structuredClone, performance },
    { codeGeneration: { strings: false, wasm: false } },
  );
  const module = new vm.SourceTextModule(artifact.source, { context });
  await module.link(() => {
    throw new Error("Unbundled bot import");
  });
  await module.evaluate();
  const ns = module.namespace as unknown as {
    createBotModule?: (d: Pick<ActiveDuelDependencies, "cards">) => {
      contractVersion: number;
      create: (c: BotConfiguration) => BotInstance;
    };
    createGeneralistBotModule?: (d: ActiveDuelDependencies) => {
      create: (c: BotConfiguration) => BotInstance;
    };
    createRandomBotModule?: (random?: () => number) => {
      create: (c: BotConfiguration) => BotInstance;
    };
    createBasicBotModule?: (d: ActiveDuelDependencies) => {
      create: (c: BotConfiguration) => BotInstance;
    };
    default?: {
      contractVersion: number;
      create: (c: BotConfiguration) => BotInstance;
    };
    contractVersion?: number;
    create?: (c: BotConfiguration) => BotInstance;
  };
  if (
    artifact.module === "builtin:basic" ||
    artifact.module === "builtin:generalist"
  ) {
    const factory =
      artifact.module === "builtin:basic"
        ? ns.createBasicBotModule!(dependencies)
        : ns.createGeneralistBotModule!(dependencies);
    basicFactories.set(artifact, factory);
    return factory.create(artifact.config);
  }
  if (artifact.module === "builtin:random") {
    const factory = ns.createRandomBotModule!;
    randomFactories.set(artifact, factory);
    return factory(createSeededRandom(seed)).create(artifact.config);
  }
  const factory =
    ns.createBotModule?.(createLazyVmCardsDependency(context, dependencies)) ??
    ns.default ??
    ns;
  if (factory.contractVersion !== 1 || typeof factory.create !== "function")
    throw new Error("Unsupported bot contract");
  const configuration: Record<string, string | number | boolean> =
    structuredClone(artifact.config);
  if (seed !== undefined && "seed" in configuration) {
    if (typeof configuration.seed !== "number")
      throw new Error("External bot seed configuration must be numeric");
    configuration.seed = seed;
  }
  const instance = factory.create(configuration);
  if (
    typeof instance.decide !== "function" ||
    typeof instance.sideboard !== "function"
  )
    throw new Error("Bot requires decide and sideboard hooks");
  return instance;
}
