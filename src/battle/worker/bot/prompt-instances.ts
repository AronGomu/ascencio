import type {
  PlayerPrompt,
  PromptCard,
} from "../../duel/contracts/player-prompt.ts";
import type {
  PublicCard,
  PublicDuelState,
  PublicLocation,
  PublicPlayerState,
} from "../../duel/contracts/public-duel-state.ts";

function zoneForLocation(
  player: PublicPlayerState,
  location: PublicLocation,
): readonly PublicCard[] {
  switch (location) {
    case "hand":
      return player.hand;
    case "deck":
      return player.deck;
    case "monster":
      return player.monsters;
    case "spellTrap":
    case "field":
      return player.spellsAndTraps;
    case "extra":
      return player.extraDeck;
    case "graveyard":
      return player.graveyard;
    case "banished":
      return player.banished;
  }
}

function findCardInZone(
  zone: readonly PublicCard[],
  location: PublicLocation,
  sequence: number,
): PublicCard | undefined {
  const direct = zone[sequence];
  if (
    direct !== undefined &&
    direct.location === location &&
    direct.sequence === sequence
  ) {
    return direct;
  }
  for (let i = 0; i < zone.length; i += 1) {
    const candidate = zone[i]!;
    if (candidate.location === location && candidate.sequence === sequence) {
      return candidate;
    }
  }
  return undefined;
}

function hasVisibleOverlayMaterial(
  player: PublicPlayerState,
  code: PromptCard["code"],
): boolean {
  for (const zone of [
    player.monsters,
    player.spellsAndTraps,
    player.hand,
    player.extraDeck,
    player.graveyard,
    player.banished,
    player.deck,
  ]) {
    for (let i = 0; i < zone.length; i += 1) {
      const materials = zone[i]!.overlayMaterials;
      for (let j = 0; j < materials.length; j += 1) {
        const material = materials[j]!;
        if (material.identityVisible && material.code === code) return true;
      }
    }
  }
  return false;
}

/** Bind permitted legal choices to observed instances. Engine prompt codes are not visibility authority. */
export function bindPromptInstances(
  prompt: PlayerPrompt,
  state: PublicDuelState | undefined,
): PlayerPrompt {
  if (!state) return prompt;
  const bind = (card: PromptCard): PromptCard => {
    const player = state.players[card.controller];
    const zone = zoneForLocation(player, card.location);
    const found = findCardInZone(zone, card.location, card.sequence);
    const visible =
      card.controller === prompt.player ||
      (card.overlay
        ? hasVisibleOverlayMaterial(player, card.code)
        : found?.code !== undefined);
    const { code, name, description, ...address } = card;
    return {
      ...address,
      ...(found && !card.overlay ? { instanceId: found.instanceId } : {}),
      ...(visible
        ? {
            ...(code === undefined ? {} : { code }),
            ...(name === undefined ? {} : { name }),
            ...(description === undefined ? {} : { description }),
          }
        : {}),
    };
  };
  const context = prompt.contextCard ? bind(prompt.contextCard) : undefined;
  return {
    ...prompt,
    ...(context ? { contextCard: context } : {}),
    choices: prompt.choices.map((choice) => {
      if (!choice.card) return choice;
      const card = bind(choice.card);
      return {
        ...choice,
        card,
        ...(card.code === undefined ? { label: "Concealed card" } : {}),
      };
    }),
  };
}
