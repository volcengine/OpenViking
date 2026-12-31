import type { HitlGroup } from './types.js';

/**
 * The confirmation rows follow the interaction spec: task name, sources, output directory,
 * compile skill, additional requirements, then the update schedule. Unlisted card types keep
 * their relative position at the end.
 */
const ROW_ORDER = [
  'compile_name',
  'compile_source',
  'compile_target',
  'compile_skill',
  'compile_instruction',
  'compile_schedule',
];

/** Cards in the order the confirmation summary lists them; the wire keeps the tool's own order. */
export const rowOrderedCards = (
  cards: HitlGroup['cards'],
): HitlGroup['cards'] =>
  cards
    .map((card, index) => ({
      card,
      index,
      rank: ROW_ORDER.indexOf(card.cardType),
    }))
    .sort((left, right) =>
      left.rank < 0 || right.rank < 0
        ? left.index - right.index
        : left.rank - right.rank,
    )
    .map(({ card }) => card);
