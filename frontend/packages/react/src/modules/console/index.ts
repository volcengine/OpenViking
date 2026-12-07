export * from './console.js';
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
  ConsoleHitlCard,
  ConsoleHitlCardOptions,
} from './hitl/types.js';

export {
  buildVikingBotMessage,
  isVikingBotMessage,
} from './chat/viking-bot-message.js';

export { readTaskReferences as readVikingBotTaskReferences } from '../../shared/task-tracking/read-references.js';
