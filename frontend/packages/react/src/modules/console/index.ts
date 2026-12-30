export * from './console.js';
export {
  ConsoleActivationPanel,
  type ConsoleActivationErrorPhase,
  type ConsoleActivationPanelProps,
  type ConsoleActivationPanelSlots,
} from './activation-card/activation-panel.js';
export {
  TaskNoticeCenter,
  TaskNoticeHandleContext,
  type TaskNoticeCenterProps,
} from './task-notice-center.js';
export type {
  ConsoleChatOptions,
  ConsoleChatService,
  ConsoleBotActivation,
  ConsoleBotActivationStatus,
  ConsoleCommandOptions,
  ConsoleMode,
  ConsoleProps,
  ConsoleSlots,
  ConsoleTaskOptions,
  ConsoleTaskService,
  ConsoleTaskSnapshot,
  ConsoleTrackedTask,
  ConsoleTaskNoticeAction,
  ConsoleTaskNoticeContent,
  ConsoleTaskNoticeContext,
  ConsoleTaskNoticeOptions,
  ConsoleTaskTrackingHandle,
} from './types.js';
export type {
  VikingBotAttachmentUpload,
  VikingBotChatEvent,
  VikingBotChatInput,
  VikingBotChatService,
  VikingBotSessionService,
} from './chat/types.js';

export type {
  ConsoleHitlOptions,
  ConsoleSourceTagSlotProps,
  ConsoleHitlCard,
  ConsoleHitlCardOptions,
} from './hitl/types.js';

export { readVikingBotMemoryWriteResult } from './chat/memory-write-result.js';

export {
  buildVikingBotMessage,
  isVikingBotMessage,
} from './chat/viking-bot-message.js';

export { readTaskReferences as readVikingBotTaskReferences } from '../../shared/task-tracking/read-references.js';

export type { ErrorFallbackSlotProps } from '../../shared/error-boundary/types.js';

export type {
  ManagedView as ConsoleManagedConversation,
  HostView as ConsoleHostConversation,
} from './managed-view.js';

export type {
  VikingBotProtocolAdapterOptions,
  VikingBotProtocolStreamInput,
} from './chat/protocols/protocol-common.js';
export { readVikingBotOpenAIResponsesEvents } from './chat/protocols/openai-responses.js';
export { readVikingBotAnthropicMessagesEvents } from './chat/protocols/anthropic-messages.js';
export { readVikingBotOpenAIChatCompletionsEvents } from './chat/protocols/openai-chat-completions.js';
