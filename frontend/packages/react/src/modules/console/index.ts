export * from './console.js';
export {
  ConsoleActivationCard,
  ConsoleActivationStatus,
  type ConsoleActivationCardProps,
} from './activation-card/activation-card.js';
export {
  ConsoleActivationPanel,
  type ConsoleActivationErrorPhase,
  type ConsoleActivationPanelProps,
} from './activation-card/activation-panel.js';
export {
  TaskNoticeCenter,
  TaskNoticeHandleContext,
  type TaskNoticeCenterProps,
} from './task-notice-center.js';
export {
  ConsoleSkeleton,
  type ConsoleSkeletonProps,
} from './console-skeleton.js';
export type {
  ConsoleChatOptions,
  ConsoleBotActivation,
  ConsoleBotActivationStatus,
  ConsoleCommandProps,
  ConsoleCommandOptions,
  ConsoleCommandFiles,
  ConsoleLabels,
  ConsoleMode,
  ConsoleProps,
  ConsoleSlots,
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

export {
  isVikingBotMemoryWriteResult,
  readVikingBotMemoryWriteResult,
} from './chat/memory-write-result.js';

export {
  buildVikingBotMessage,
  isVikingBotMessage,
} from './chat/viking-bot-message.js';

export { readTaskReferences as readVikingBotTaskReferences } from '../../shared/task-tracking/read-references.js';

export type { ErrorFallbackSlotProps } from '../../shared/error-boundary/types.js';
