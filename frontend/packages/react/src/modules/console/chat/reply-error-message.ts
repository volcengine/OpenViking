import type { VikingBotMessage } from '../../../components/viking-bot/model.js';

export function appendReplyError(
  messages: VikingBotMessage[],
  failure: Error,
): VikingBotMessage[] {
  return [
    ...messages,
    {
      id: globalThis.crypto.randomUUID(),
      turnId: messages.at(-1)?.turnId,
      role: 'system' as const,
      tone: 'error' as const,
      parts: [{ type: 'text' as const, text: failure.message }],
      clientError: failure,
    },
  ];
}
