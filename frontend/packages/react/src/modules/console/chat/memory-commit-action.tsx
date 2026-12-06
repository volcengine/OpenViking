import CommitIcon from '../../../../../icons/svg/viking-bot/session-commit.svg?react';
import CheckIcon from '../../../../../icons/svg/viking-bot/session-commit-success.svg?react';
import { getVikingBotMemoryCommitLabel } from '../../../components/viking-bot/memory-commit-label.js';
import type { VikingBotMessage } from '../../../components/viking-bot/model.js';
import type { Locale } from '../../../shared/locale.js';

type Action = NonNullable<VikingBotMessage['action']>;
export const memoryCommitActionKey = 'commit-session';

export function memoryCommitAction(
  locale: Locale,
  status: Action['status'],
): Action {
  return {
    key: memoryCommitActionKey,
    label: getVikingBotMemoryCommitLabel(locale, status === 'success'),
    status,
    appearance: 'pill',
    icon: status === 'success' ? <CheckIcon /> : <CommitIcon />,
    loading: status === 'pending' || status === 'submitted',
  };
}
