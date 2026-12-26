import type {
  ConversationViewProps as View,
  VikingBotProps,
} from '../../components/viking-bot/types.js';

type Draft =
  | { draft: string; onDraftChange: (value: string) => void }
  | { draft?: never; onDraftChange?: (value: string) => void };
type Appearance = Pick<
  View,
  | 'debugContext'
  | 'unavailable'
  | 'unavailableMessage'
  | 'labels'
  | 'slots'
  | 'composerRef'
  | 'onCopy'
  | 'onMessageAction'
  | 'sessions'
  | 'quickInputs'
  | 'onQuickInputSelect'
> &
  Draft & {
    attachments?: never;
    onAddFiles?: never;
    onRemoveAttachment?: never;
    accept?: never;
  };

export type ManagedView = Appearance & {
  references?: never;
  interaction?: never;
  messages?: never;
  listKey?: never;
  streaming?: never;
  onSend?: never;
  onCancel?: never;
  sending?: never;
  submitting?: never;
  canSendWhileStreaming?: never;
};
export type HostView = Appearance &
  Pick<View, 'listKey' | 'references' | 'streaming' | 'onCancel'> &
  Pick<VikingBotProps, 'interaction'> &
  (
    | Pick<View, 'messages' | 'onSend'>
    | { messages?: never; onSend: NonNullable<View['onSend']> }
  );
