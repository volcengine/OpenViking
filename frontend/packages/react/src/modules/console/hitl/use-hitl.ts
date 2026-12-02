import { nextCard } from './next-card.js';
import { sourceSuggestions } from './directory-validation.js';
import { useHitlActions } from './use-hitl-actions.js';
import { useState } from 'react';
import type { VikingBotInteractionProps } from '../../../components/viking-bot/index.js';
import type { Locale } from '../../../shared/locale.js';
import { useMonitoringBinding } from '../../../shared/monitoring/context.js';
import { readData, tagData } from '../../../shared/monitoring/data.js';
import type { VikingBotChatResult } from '../chat/types.js';
import type { ConsoleHitlOptions } from './types.js';
import { pendingGroup } from './protocol.js';
import { useHitlScope } from './use-hitl-scope.js';
import {
  createHitlDelivery,
  withDeliveryLock,
  type HitlDraft,
} from './delivery.js';
import { validateWikiConfirmation, wikiConfirmation } from './confirmation.js';
import { hitlLabels } from './locales.js';
import { confirmationInteraction } from '../../../components/viking-bot/confirmation/viking-bot-confirmation.js';
import { resolveInteractionLabels } from '../../../components/viking-bot/interaction/labels.js';
import { presentCard } from './fields.js';
import type { CompilePickerScope } from './picker-fields.js';
import { summarizeMessages } from './summary.js';
import {
  clarificationFlow,
  confirmedSources,
  outputDirectories,
} from './flow.js';
import {
  answeredCards,
  retryGroup,
  stepBack,
  withEarlierAnswer,
} from './steps.js';

/** A tool call belongs to one controller, session and user turn. */
export function useHitl(
  chat: VikingBotChatResult,
  enabled: boolean,
  locale: Locale,
  options?: ConsoleHitlOptions | false,
  pickerScope: CompilePickerScope & { customChat?: boolean } = {},
) {
  const monitoring = useMonitoringBinding();
  const { requestOptions } = pickerScope;
  const { client, owner, userId } = useHitlScope(
    chat,
    requestOptions,
    pickerScope.customChat,
  );
  const [draft, setDraft] = useState<HitlDraft>();
  const config = options === false ? undefined : options;
  const lastUser = [...chat.messages]
    .reverse()
    .find((message) => message.role === 'user');
  const raw =
    lastUser?.parts[0]?.type === 'text' ? lastUser.parts[0].text : undefined;
  const detected = pendingGroup(chat.messages, config);
  const retry = retryGroup(draft, owner, raw);
  const group = detected ?? retry;
  const same = draft?.owner === owner && draft.group.id === group?.id;
  const answers = same ? draft.answers : {};
  const earlier = same ? draft.earlier : undefined;
  const turnUser = retry ? draft?.turnUser : lastUser;
  const flow = group && clarificationFlow(group, answers);
  const card = nextCard(flow, answers, Boolean(same && draft.manual), locale);
  const answered = answeredCards(flow?.cards, answers);
  const recommendations =
    group && card
      ? outputDirectories(card, group, answers, flow?.output, userId)
      : [];
  const active =
    enabled &&
    options !== false &&
    Boolean(group && card) &&
    !(same && draft.closed) &&
    (Boolean(retry) || (chat.status === 'idle' && chat.responseComplete));
  const draftState = group && {
    owner,
    group,
    turnUser,
    answers,
    earlier,
    // "Previous" replaces the draft with this object, so the failed group travels too.
    ...(same && { failedGroupId: draft.failedGroupId, manual: draft.manual }),
  };
  const scopeKey = pickerScope.scopeKey;
  const requestKey = JSON.stringify([scopeKey, chat.sessionId, card?.id]);
  const index = answered.length;
  const total = flow?.cards.length ?? 0;
  const wikiDefaults =
    active && group && client
      ? wikiConfirmation(group, turnUser, locale, userId)
      : undefined;
  const defaults =
    !draftState?.manual && index === 0 ? wikiDefaults : undefined;
  const key = JSON.stringify([scopeKey, lastUser?.id, group?.id, card?.id]);
  const confirmationKey =
    defaults && JSON.stringify([defaults.answers, userId]);
  const { canAct, canConfirm, confirmationState, current } = useHitlActions(
    owner,
    key,
    client,
    confirmationKey,
  );
  const deliver =
    draftState &&
    createHitlDelivery(
      draftState,
      owner.send,
      () => owner.active && current.current.owner === owner,
      setDraft,
    );
  const confirmation =
    defaults && draftState && client && deliver
      ? confirmationInteraction({
          requestKey: JSON.stringify({ requestKey, confirmationKey }),
          title: hitlLabels(locale).confirmationTitle,
          rows: defaults.rows,
          locale,
          onEdit: () => {
            if (canConfirm()) {
              setDraft({ ...draftState, manual: true });
            }
          },
          onConfirm: async () => {
            if (!canConfirm()) {
              return;
            }
            confirmationState.validating = true;
            try {
              const signal =
                requestOptions?.signal ?? new AbortController().signal;
              await validateWikiConfirmation(
                defaults,
                client,
                requestOptions,
                signal,
                locale,
                userId,
              );
            } finally {
              confirmationState.validating = false;
            }
            if (canConfirm()) {
              await withDeliveryLock(owner, () => deliver(defaults.answers));
            }
          },
        })
      : undefined;
  const interaction: VikingBotInteractionProps | undefined =
    !active || !group || !card || !draftState || !deliver
      ? undefined
      : {
          requestKey,
          ...presentCard(
            withEarlierAnswer(card, earlier),
            locale,
            { ...pickerScope, client },
            recommendations,
            card.cardType === 'compile_source' &&
              draftState.manual &&
              wikiDefaults
              ? wikiDefaults.sources
              : sourceSuggestions(card, turnUser),
            confirmedSources(group, answers),
            { userId, kept: earlier?.id === card.id },
          ),
          index,
          total,
          ...(!card.options?.createRequest && index < total - 1
            ? { labels: { submit: resolveInteractionLabels(locale).next } }
            : {}),
          onCancel: () => canAct() && setDraft({ ...draftState, closed: true }),
          onPrevious: answered.length
            ? () => {
                if (!canAct()) {
                  return;
                }
                setDraft({ ...draftState, ...stepBack(answered, answers) });
              }
            : undefined,
          onSubmit: async (answer) => {
            if (!canAct() || answer.kind !== card.request.kind) {
              return;
            }
            const next = { ...answers, [card.id]: answer };
            // Later cards are still unanswered, so only remember this answer.
            if (group.cards.some(({ id }) => !next[id])) {
              return setDraft({ ...draftState, answers: next });
            }
            await withDeliveryLock(owner, () => deliver(next));
          },
        };
  const messages = summarizeMessages(chat.messages, locale, config);
  tagData(monitoring, messages, readData(monitoring, [chat.messages]));
  return { interaction: confirmation ?? interaction, messages };
}
