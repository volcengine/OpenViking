import type { VikingBotProps } from '../../components/viking-bot/index.js';

// useConversation supplies these even when the caller passes an object through a spread.
type ManagedFields =
  | 'messages'
  | 'onSend'
  | 'listKey'
  | 'streaming'
  | 'sending'
  | 'canSendWhileStreaming'
  | 'submitting'
  | 'onCancel';

export type ManagedView = Omit<
  Partial<VikingBotProps>,
  ManagedFields | 'onOpenUri'
> & {
  [Key in ManagedFields]?: never;
};
