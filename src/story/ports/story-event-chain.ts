import {
  array,
  freeze,
  integer,
  literal,
  record,
  text,
  unique,
} from "./release-value.ts";
export interface StoryEventChain {
  readonly schemaVersion: 1;
  readonly entryBeatId: string;
  readonly nodes: readonly {
    readonly beatId: string;
    readonly next: string | null;
    readonly choices: readonly {
      readonly id: string;
      readonly target: string;
    }[];
    readonly media?: {
      readonly kind: "image" | "audio" | "video";
      readonly logicalId: string;
      readonly timeoutMs: number;
    };
  }[];
}
const CHAIN_KEYS = ["schemaVersion", "entryBeatId", "nodes"] as const;
const NODE_KEYS = ["beatId", "next", "choices"] as const;
const NODE_MEDIA_KEYS = ["beatId", "next", "choices", "media"] as const;
const CHOICE_KEYS = ["id", "target"] as const;
const MEDIA_KEYS = ["kind", "logicalId", "timeoutMs"] as const;

function invalidChain(pointer: string): never {
  const error = new Error(`STORY_CHAIN_INVALID: ${pointer}`);
  Object.assign(error, { pointer });
  throw error;
}
export function parseStoryEventChain(
  value: unknown,
  beats: readonly string[],
  choices: readonly string[],
): StoryEventChain {
  const chain = record(value, CHAIN_KEYS);
  const nodes = array(
    chain.nodes,
    (item) => {
      const hasMedia =
        item !== null && typeof item === "object" && "media" in item;
      const node = record(item, hasMedia ? NODE_MEDIA_KEYS : NODE_KEYS);
      const selected = array(
        node.choices,
        (choiceItem) => {
          const choice = record(choiceItem, CHOICE_KEYS);
          return { id: text(choice.id, 256), target: text(choice.target, 256) };
        },
        32,
      );
      if (selected.length > 1) unique(selected, (c) => c.id);
      let media: StoryEventChain["nodes"][number]["media"];
      if (node.media !== undefined) {
        const m = record(node.media, MEDIA_KEYS);
        media = {
          kind: literal(m.kind, "image", "audio", "video"),
          logicalId: text(m.logicalId, 1024),
          timeoutMs: integer(m.timeoutMs, 100, 120_000),
        };
      }
      return {
        beatId: text(node.beatId, 256),
        next: node.next === null ? null : text(node.next, 256),
        choices: selected,
        ...(media ? { media } : {}),
      };
    },
    10_000,
  );
  const byId = new Map<string, StoryEventChain["nodes"][number]>();
  for (let i = 0; i < nodes.length; i++) {
    const node = nodes[i]!;
    if (byId.has(node.beatId)) unique(nodes, (entry) => entry.beatId);
    byId.set(node.beatId, node);
  }
  const entryBeatId = text(chain.entryBeatId, 256);
  if (!byId.has(entryBeatId)) invalidChain("/chain/entryBeatId");
  const beatSet = new Set(beats);
  const choiceSet = new Set(choices);
  const reverse = new Map<string, string[]>();
  const terminals: string[] = [];
  for (let index = 0; index < nodes.length; index++) {
    const node = nodes[index]!;
    const hasChoices = node.choices.length > 0;
    if (!beatSet.has(node.beatId) || (node.next !== null && hasChoices))
      invalidChain(`/chain/nodes/${index}/beatId`);
    if (node.next !== null) {
      if (!byId.has(node.next)) invalidChain(`/chain/nodes/${index}/next`);
      let predecessors = reverse.get(node.next);
      if (predecessors === undefined) {
        predecessors = [];
        reverse.set(node.next, predecessors);
      }
      predecessors.push(node.beatId);
    } else if (hasChoices) {
      for (
        let choiceIndex = 0;
        choiceIndex < node.choices.length;
        choiceIndex++
      ) {
        const c = node.choices[choiceIndex]!;
        if (!choiceSet.has(c.id))
          invalidChain(`/chain/nodes/${index}/choices/${choiceIndex}/id`);
        if (!byId.has(c.target))
          invalidChain(`/chain/nodes/${index}/choices/${choiceIndex}/target`);
        let predecessors = reverse.get(c.target);
        if (predecessors === undefined) {
          predecessors = [];
          reverse.set(c.target, predecessors);
        }
        predecessors.push(node.beatId);
      }
    } else {
      terminals.push(node.beatId);
    }
  }
  const reachable = new Set<string>(),
    pending = [entryBeatId];
  for (let i = 0; i < pending.length; i++) {
    const id = pending[i]!;
    if (reachable.has(id)) continue;
    reachable.add(id);
    const node = byId.get(id)!;
    if (node.next !== null) pending.push(node.next);
    for (let j = 0; j < node.choices.length; j++)
      pending.push(node.choices[j]!.target);
  }
  const completing = new Set<string>();
  for (let i = 0; i < terminals.length; i++) {
    const id = terminals[i]!;
    if (completing.has(id)) continue;
    completing.add(id);
    const predecessors = reverse.get(id);
    if (predecessors !== undefined) {
      for (let j = 0; j < predecessors.length; j++)
        terminals.push(predecessors[j]!);
    }
  }
  if (reachable.size !== nodes.length || completing.size !== nodes.length)
    invalidChain("/chain/nodes");
  return freeze({
    schemaVersion: literal(chain.schemaVersion, 1),
    entryBeatId,
    nodes,
  });
}
