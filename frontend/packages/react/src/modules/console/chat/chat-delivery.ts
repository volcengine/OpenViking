import type { VikingBotDraft } from '../../../components/viking-bot/model.js';

export function trackDelivery(
  current: () => boolean,
  signal: AbortSignal,
  onDelivered: (() => void) | undefined,
  undelivered: VikingBotDraft[],
) {
  let accepted = false;
  return {
    accepted: () => accepted,
    accept: () => {
      if (accepted || !current()) return;
      accepted = true;
      undelivered.length = 0;
      if (!signal.aborted) onDelivered?.();
    },
  };
}
