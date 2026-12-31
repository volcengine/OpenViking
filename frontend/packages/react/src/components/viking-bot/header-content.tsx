import type { ConversationViewProps } from './types.js';
import { VikingBotSessionActions } from './session-actions.js';

type Props = Pick<
  ConversationViewProps,
  'slots' | 'sessions' | 'onOpenUri' | 'onCopy' | 'labels'
>;
/** Preserve an explicit host header, including null, before falling back to session controls. */
export function renderHeaderContent({ slots, sessions, ...props }: Props) {
  const { header, headerActions } = slots ?? {};
  return header !== undefined ? (
    header
  ) : sessions || headerActions ? (
    <VikingBotSessionActions
      {...props}
      sessions={sessions}
      extra={headerActions}
    />
  ) : null;
}
