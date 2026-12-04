import { nextCard } from './next-card.js';
import { sourceSuggestions } from './directory-validation.js';
import { useHitlActions } from './use-hitl-actions.js';
import { useMemo, useState } from 'react';
import type { VikingBotInteractionProps } from '../../../components/viking-bot/index.js';
import type { Locale } from '../../../shared/locale.js';
import { getI18nRevision } from '../../../i18n/instance.js';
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
import { compileInteractionLabels, hitlLabels } from './locales.js';
import { confirmationInteraction } from '../../../components/viking-bot/confirmation/viking-bot-confirmation.js';
import { presentCard } from './fields.js';
import { previousCompileContext } from './compile-context.js';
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
  const requestOptions = pickerScope.requestOptions;
  const scope = useHitlScope(chat, requestOptions, pickerScope.customChat);
  const { client, owner, userId } = scope;
  const [draft, setDraft] = useState<HitlDraft>();
  const config = options === false ? undefined : options;
  const lastUser = useMemo(
    () =>
      [...chat.messages].reverse().find((message) => message.role === 'user'),
    [chat.messages],
  );
  const raw =
    lastUser?.parts[0]?.type === 'text' ? lastUser.parts[0].text : undefined;
  const detected = useMemo(
    () => pendingGroup(chat.messages, config),
    [chat.messages, config],
  );
  const retry = retryGroup(draft, owner, raw);
  const group = detected ?? retry;
  const same = draft?.owner === owner && draft.group.id === group?.id;
  const answers = same ? draft.answers : {};
  const earlier = same ? draft.earlier : undefined;
  const turnUser = retry ? draft?.turnUser : lastUser;
  const previous = useMemo(
    () => previousCompileContext(chat.messages, group?.id),
    [chat.messages, group?.id],
  );
  const flow = group && clarificationFlow(group, answers, previous);
  const card = nextCard(flow, answers, Boolean(same && draft.manual));
  const answered = answeredCards(flow?.cards, answers);
  const recommendations =
    group && card
      ? outputDirectories(card, group, answers, flow?.output, userId, previous)
      : [];
  const active =
    enabled &&
    options !== false &&
    Boolean(group && card) &&
    !(same && draft.closed) &&
    (Boolean(retry) ||
      (chat.status === 'idle' &&
        (chat.responseComplete ?? chat.restoredResponseComplete)));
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
      ? wikiConfirmation(group, turnUser, { userId })
      : undefined;
  const defaults =
    !draftState?.manual && index === 0 ? wikiDefaults : undefined;
  const key = JSON.stringify([scopeKey, lastUser?.id, group?.id, card?.id]);
  const confirmationKey =
    defaults && JSON.stringify([defaults.answers, userId]);
  const { canAct, canConfirm, confirm, current } = useHitlActions(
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
          title: hitlLabels().confirmationTitle(flow?.output),
          rows: defaults.rows,
          locale,
          onEdit: () => {
            if (!canConfirm()) return;
            setDraft({ ...draftState, manual: true });
          },
          onConfirm: () =>
            confirm(
              () =>
                validateWikiConfirmation(defaults, client, {
                  requestOptions,
                  signal:
                    requestOptions?.signal ?? new AbortController().signal,
                  userId,
                }),
              () => withDeliveryLock(owner, () => deliver(defaults.answers)),
            ),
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
            {
              ...pickerScope,
              client,
              renderSourceTag: config?.renderSourceTag,
            },
            recommendations,
            sourceSuggestions(card, turnUser, previous.prompt),
            group.cards.some(
              ({ id, cardType }) =>
                cardType === 'compile_source' && answers[id],
            )
              ? confirmedSources(group, answers)
              : (previous.sources ?? []),
            { userId, kept: earlier?.id === card.id, output: flow?.output },
          ),
          index,
          total,
          labels: card.options?.createRequest
            ? undefined
            : compileInteractionLabels(locale, index, total),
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
  const messages = useMemo(
    () => summarizeMessages(chat.messages, locale, config),
    [chat.messages, locale, config, getI18nRevision()],
  );
  tagData(monitoring, messages, readData(monitoring, [chat.messages]));
  return { interaction: confirmation ?? interaction, messages };
}
