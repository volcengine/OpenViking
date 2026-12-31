import type { VikingBotInteractionAnswer } from '../../../components/viking-bot/interaction/types.js';

import type { VikingBotMessage } from '../../../components/viking-bot/model.js';
import { formatAnswers } from './answers.js';
import type { HitlGroup } from './types.js';
import type { VikingBotChatResult } from '../chat/types.js';

/** Report one native answer payload through the existing conversation transport. */
async function deliverHitlAnswer(
  send: VikingBotChatResult['send'],
  input: string,
  close: () => void,
  fail: () => void,
) {
  let delivered = false;
  const sent = await send({ text: input, attachments: [] }, () => {
    delivered = true;
    close();
  });
  if (delivered) return;
  if (sent) close();
  else fail();
}

export interface HitlDraft {
  owner: object;
  group: HitlGroup;
  turnUser?: VikingBotMessage;
  answers: Readonly<Record<string, VikingBotInteractionAnswer>>;
  closed?: boolean;
  manual?: boolean;
  failedInput?: string;
  pendingInput?: string;
  /**
   * The group whose send failed. Kept by id because the input is rebuilt from the
   * answers, and going back and forth changes it — matching on the text alone would
   * lose the form the user needs to correct.
   */
  failedGroupId?: string;
  /** The answer removed by "previous"; it prefills the card it belonged to. */
  earlier?: { id: string; answer: VikingBotInteractionAnswer };
}

export async function withDeliveryLock(
  owner: { locked: boolean },
  send: () => Promise<void>,
) {
  owner.locked = true;
  try {
    await send();
  } finally {
    owner.locked = false;
  }
}

export function createHitlDelivery(
  draft: HitlDraft,
  send: VikingBotChatResult['send'],
  ownsDraft: () => boolean,
  update: (draft: HitlDraft) => void,
) {
  return async (answers: HitlDraft['answers']) => {
    const input = formatAnswers(
      draft.group,
      draft.group.cards.map(({ id }) => answers[id]),
    );
    update({ ...draft, pendingInput: input });
    await deliverHitlAnswer(
      send,
      input,
      () => {
        if (!ownsDraft()) return;
        // A successful send ends the retry: the next group must not inherit it.
        update({
          ...draft,
          answers,
          closed: true,
          failedInput: undefined,
          failedGroupId: undefined,
        });
      },
      () => {
        if (!ownsDraft()) return;
        update({ ...draft, failedInput: input, failedGroupId: draft.group.id });
        throw new Error();
      },
    );
  };
}
