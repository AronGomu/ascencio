/* Which beats this player has read, by beat id. Deliberately not part of
   `StoryState`: the read log belongs to the reader, not to a save slot. A
   load rolls the story back, and skip still has to fast-forward everything
   that was read before the rollback — which is what a save-scoped log would
   throw away. Beat ids rather than indexes, so inserting a beat later does
   not silently mark its neighbours as read. */

interface AppendOnlyBeatStore {
  readonly entries: string[];
  readonly indexById: Map<string, number>;
}

/** Persistent, append-only prefix view over an append-only beat store.
    Advancing the tip appends in O(1) without mutating earlier views; branching
    from a non-tip snapshot forks once so every historical view remains
    completely immutable. */
class VersionedReadLog implements ReadonlySet<string> {
  readonly #store: AppendOnlyBeatStore;
  readonly #length: number;

  constructor(store: AppendOnlyBeatStore, length: number) {
    this.#store = store;
    this.#length = length;
  }

  get size(): number {
    return this.#length;
  }

  has(value: string): boolean {
    const index = this.#store.indexById.get(value);
    return index !== undefined && index < this.#length;
  }

  withAdded(id: string): ReadonlySet<string> {
    if (this.has(id)) return this;
    if (this.#length === this.#store.entries.length) {
      this.#store.indexById.set(id, this.#length);
      this.#store.entries.push(id);
      return new VersionedReadLog(this.#store, this.#length + 1);
    }
    const entries = this.#store.entries.slice(0, this.#length);
    const indexById = new Map<string, number>();
    for (let i = 0; i < entries.length; i++) indexById.set(entries[i]!, i);
    indexById.set(id, entries.length);
    entries.push(id);
    return new VersionedReadLog({ entries, indexById }, entries.length);
  }

  forEach(
    callbackfn: (
      value: string,
      value2: string,
      set: ReadonlySet<string>,
    ) => void,
    thisArg?: unknown,
  ): void {
    const { entries } = this.#store;
    for (let i = 0; i < this.#length; i++) {
      const value = entries[i]!;
      callbackfn.call(thisArg, value, value, this);
    }
  }

  *entries(): SetIterator<[string, string]> {
    const { entries } = this.#store;
    for (let i = 0; i < this.#length; i++) {
      const value = entries[i]!;
      yield [value, value];
    }
  }

  *keys(): SetIterator<string> {
    const { entries } = this.#store;
    for (let i = 0; i < this.#length; i++) yield entries[i]!;
  }

  values(): SetIterator<string> {
    return this.keys();
  }

  [Symbol.iterator](): SetIterator<string> {
    return this.keys();
  }

  #materialize(): Set<string> {
    return new Set(this.keys());
  }

  union<U>(other: ReadonlySetLike<U>): Set<string | U> {
    return this.#materialize().union(other);
  }

  intersection<U>(other: ReadonlySetLike<U>): Set<string & U> {
    return this.#materialize().intersection(other);
  }

  difference<U>(other: ReadonlySetLike<U>): Set<string> {
    return this.#materialize().difference(other);
  }

  symmetricDifference<U>(other: ReadonlySetLike<U>): Set<string | U> {
    return this.#materialize().symmetricDifference(other);
  }

  isSubsetOf(other: ReadonlySetLike<unknown>): boolean {
    return this.#materialize().isSubsetOf(other);
  }

  isSupersetOf(other: ReadonlySetLike<unknown>): boolean {
    return this.#materialize().isSupersetOf(other);
  }

  isDisjointFrom(other: ReadonlySetLike<unknown>): boolean {
    return this.#materialize().isDisjointFrom(other);
  }
}

/** The log with one more beat in it. Returns a new immutable `ReadonlySet`
    rather than mutating the one it was handed, in O(1) amortized time along
    linear history so callers can reassign and compare by reference. */
export function withBeatRead(
  beats: ReadonlySet<string>,
  id: string,
): ReadonlySet<string> {
  if (beats.has(id)) return beats;
  if (beats instanceof VersionedReadLog) return beats.withAdded(id);
  const entries: string[] = [];
  const indexById = new Map<string, number>();
  for (const beat of beats) {
    indexById.set(beat, entries.length);
    entries.push(beat);
  }
  indexById.set(id, entries.length);
  entries.push(id);
  return new VersionedReadLog({ entries, indexById }, entries.length);
}
