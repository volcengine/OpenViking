import type { clarificationFlow } from './flow.js';
import type { Locale } from '../../../shared/locale.js';
import { hitlLabels } from './locales.js';
import type { HitlDraft } from './delivery.js';

type Answers = HitlDraft['answers'];

export function nextCard(
  flow: ReturnType<typeof clarificationFlow> | undefined,
  answers: Answers,
  manual: boolean,
) {
  const pendingCard = flow?.cards.find(({ id }) => !answers[id]);
  return !manual &&
    flow?.output === 'wiki' &&
    pendingCard?.cardType === 'compile_name' &&
    !pendingCard.options?.createRequest &&
    pendingCard.request.kind === 'text' &&
    !pendingCard.request.initialValue
    ? {
        ...pendingCard,
        request: {
          ...pendingCard.request,
          initialValue: hitlLabels().wikiTaskName,
        },
      }
    : pendingCard;
}
