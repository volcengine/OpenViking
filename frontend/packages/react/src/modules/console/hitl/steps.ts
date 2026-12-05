import type { HitlCard } from './types.js';
import type { HitlDraft } from './delivery.js';

type Answers = HitlDraft['answers'];

/**
 * Whether a failed send still owns the form. The group id is checked first: going
 * back and forth rebuilds the input text, so matching the text alone would drop
 * the form the user has to correct.
 */
export function retryGroup(
  draft: HitlDraft | undefined,
  owner: object,
  raw: string | undefined,
) {
  if (draft?.owner !== owner || raw === undefined) return undefined;
  const { failedGroupId, failedInput, pendingInput, group } = draft;
  return failedGroupId === group.id ||
    failedInput === raw ||
    pendingInput === raw
    ? group
    : undefined;
}

/** The cards answered so far, in display order; the last one is where "previous" returns. */
export function answeredCards(
  cards: readonly HitlCard[] | undefined,
  answers: Answers,
) {
  return cards?.filter(({ id }) => answers[id]) ?? [];
}

/** The same card with the user's earlier answer as its initial value. */
export function withEarlierAnswer(
  card: HitlCard,
  earlier: HitlDraft['earlier'],
): HitlCard {
  const { request } = card;
  if (!earlier || earlier.id !== card.id) return card;
  const { answer } = earlier;
  // Each branch pairs an answer kind with its request kind, so the value type matches.
  if (answer.kind === 'text' && request.kind === 'text')
    return { ...card, request: { ...request, initialValue: answer.value } };
  if (answer.kind === 'choice' && request.kind === 'choice')
    return { ...card, request: { ...request, initialValue: answer.value } };
  if (answer.kind === 'repair' && request.kind === 'repair')
    return { ...card, request: { ...request, initialValue: answer.value } };
  if (answer.kind === 'schedule' && request.kind === 'schedule')
    return { ...card, request: { ...request, initialValue: answer.value } };
  return card;
}

/**
 * Steps back to the last answered card. Its answer leaves the confirmed set, so
 * the card becomes current again, and is kept aside to prefill it.
 */
export function stepBack(
  answered: readonly HitlCard[],
  answers: Answers,
): Pick<HitlDraft, 'answers' | 'earlier'> {
  const previous = answered.at(-1)!;
  const rest = { ...answers };
  delete rest[previous.id];
  return {
    answers: rest,
    earlier: { id: previous.id, answer: answers[previous.id]! },
  };
}
