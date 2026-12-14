import type { VikingBotProps } from './types.js';
import { VikingBotSessionActions } from './session-actions.js';

type Props = Pick<
  VikingBotProps,
  'slots' | 'sessions' | 'onOpenUri' | 'onCopy' | 'labels' | 'locale'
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
