import type { ConsoleModeControl } from './mode-control.js';
import type { ManagedView, HostView } from './managed-view.js';
import type { RootAttributes } from '../../shared/root-attributes.js';
import type {
  ConsoleTaskService,
  ConsoleTrackedTaskReference,
} from './task-tracking-types.js';
import type { ErrorFallback } from '../../shared/error-boundary/types.js';
import type { ReactNode, Ref, SetStateAction } from 'react';
import type {
  UseVikingBotChatOptions,
  VikingBotChatService,
  VikingBotSessionService,
} from './chat/types.js';
import type {
  CommandConsoleCommandDefinition,
  CommandConsoleRecordContent,
  CommandConsoleRecord,
} from '../../components/command-console/index.js';
import type {
  VikingBotReference,
  VikingBotReferences,
} from '../../components/viking-bot/index.js';
import type { ConversationViewProps } from '../../components/viking-bot/types.js';

import { type ConsoleTaskNoticeOptions } from './task-notice-types.js';
export {
  type ConsoleTaskNoticeAction,
  type ConsoleTaskNoticeContent,
  type ConsoleTaskNoticeContext,
  type ConsoleTaskNoticeOptions,
} from './task-notice-types.js';

export type {
  ConsoleTaskService,
  ConsoleTaskTrackingHandle,
  ConsoleTrackedTaskReference,
} from './task-tracking-types.js';

export type {
  TaskSnapshot as ConsoleTaskSnapshot,
  TrackedTask as ConsoleTrackedTask,
} from '../../shared/task-tracking/types.js';

export type ConsoleMode = 'conversation' | 'command';

/** Whether the Bot runtime is ready for an eligible library. */
export type ConsoleBotActivationStatus = 'not-started' | 'ready';

/** Optional lifecycle managed by the host for the current library and identity. */
export interface ConsoleBotActivation {
  /** Resolved startup result for the current scope. Console skips its initial lookup when supplied. */
  initialState?:
    | { status: ConsoleBotActivationStatus }
    | { status: 'error'; error: unknown };
  /**
   * Confirm whether the current scope allows Bot use. The tab stays visible while
   * checking or on failure; false hides it, while true proceeds to runtime readiness.
   */
  isEligible: (signal: AbortSignal) => Promise<boolean>;
  /** Read runtime readiness after the library has allowed access. */
  getStatus: (signal: AbortSignal) => Promise<ConsoleBotActivationStatus>;
  /** Start the Bot after the user selects Enable. Console checks status again after it resolves. */
  start: (signal: AbortSignal) => Promise<void>;
  /** Disable the Enable action while a host prerequisite is incomplete. */
  startDisabled?: boolean;
  /** Validate an Enable click without entering the activation state; return false to stop. */
  onBeforeStart?: () => boolean;
  /** Optional introduction media. Console renders an illustration by default. */
  media?: ReactNode;
}

export interface ConsoleCommandGuide {
  description: string;
  examples: readonly [string, ...string[]];
  quickStart?: CommandConsoleCommandDefinition['quickStart'];
}

export interface ConsoleSlots {
  /** 渲染异常时替换失败区域。Replaces a section after a rendering failure. */
  errorFallback?: ErrorFallback;
  toolbar?: ReactNode;
  /** Product-specific billing or prerequisite controls next to Enable. */
  activationActions?: ReactNode;
  commandHelp?: ReactNode;
}

export type { ConsoleExternalTaskNotice } from './task-tracking-types.js';

/** 自定义对话服务，最少实现 createSession 和 stream。Add session history methods only when needed. */
export interface ConsoleChatService
  extends VikingBotChatService, VikingBotSessionService {}

/** Options for managed chat. Omit service for the native client. */
export type ConsoleChatOptions = Omit<
  UseVikingBotChatOptions,
  | 'enabled'
  | 'sessionId'
  | 'initialMessages'
  | 'service'
  | 'taskService'
  | 'persistenceDisabled'
  | 'requestOptions'
> & {
  /** 自定义服务至少实现 createSession 和 stream，省略则使用原生服务。History also requires listSessions and loadMessages or watchMessages. */
  service?: ConsoleChatService;
  /** 使用快捷输入后通知宿主。自定义填入用 conversation.onQuickInputSelect。Observe a shortcut without taking over insertion. */
  onQuickInputUsed?: ConversationViewProps['onQuickInputUsed'];
  /** Gate chat on a host-managed Bot lifecycle. Keep the adapter stable for the current scope. */
  activation?: ConsoleBotActivation;
  /** Report the ready-to-use session and composer state to the host. */
  onSessionStateChange?: (state: {
    id?: string;
    ready: boolean;
    busy: boolean;
  }) => void;
  /** 自定义人工确认交互，传 false 禁用。Override or disable interactive questions. */
  hitl?: import('./hitl/types.js').ConsoleHitlOptions | false;
  /** Control selected references while Console loads the picker tree and search. Console notifies the host to remove submitted references and clears selection when resetting the conversation. */
  referenceSelection?: Pick<VikingBotReferences, 'value' | 'onChange'> & {
    /** Replaces the draft references from a host action while chat is ready and idle. */
    replaceRef?: Ref<(reference: VikingBotReference) => void>;
  };
};

export interface ConsoleCommandOptions {
  /** Opt in to browser-local command history. Provide a stable, credential-free key for the environment, library, and user. */
  historyKey?: string;
  /** Commands implemented by the host for its own service. Built-in command names take precedence. */
  hostCommands?: readonly (Omit<
    CommandConsoleCommandDefinition,
    'inputAliases' | 'preserveInputPrefix'
  > & {
    execute: (
      argumentsText: string,
      signal?: AbortSignal,
    ) => Promise<CommandConsoleRecordContent>;
  })[];
  /** Administrator commands require explicit opt-in and server-side authorization. */
  adminCommandsEnabled?: boolean;
  /** Limit the command palette and execution to commands available in the host. */
  allowCommand?: (name: string) => boolean;
  /** Open the host's local upload page for add-resource without explicit flags. */
  onOpenLocalResourceImport?: () => void;
  /** The host can reuse its OVPack import dialog to confirm the local file. */
  choosePackFile?: (
    targetUri: string,
    signal?: AbortSignal,
  ) => Promise<File | undefined>;
  onPackImported?: (uri: string) => void;
}

export interface ConsoleHistoryEntry {
  id: string;
  command: string;
  createdAtMs: number;
}

export interface ConsoleTaskOptions {
  /** Task queries use native HTTP by default; hosts can adapt another backend. */
  service?: ConsoleTaskService;
  /**
   * 宿主自己发起的任务，Console 会把它们登记进通知调度并按状态轮询。
   * 与命令、工具调用产生的任务共用同一套去重与生命周期。
   *
   * Tasks the host starts itself. Console registers them with the notice scheduler and
   * polls them by status, sharing de-duplication and lifecycle with command and tool tasks.
   */
  tracked?: readonly ConsoleTrackedTaskReference[];
  /** 任务通知定制；省略时按任务状态使用默认标题、说明和按钮。 Per-task notice overrides; omit for defaults. */
  notices?: ConsoleTaskNoticeOptions;
}

/** Options shared by Console and useConsole. */
export interface ConsoleOptions {
  /** Change with the identity when using dynamic credential/identity functions. */
  scopeKey?: string;
  /** Enabled modes, in toolbar order. Omitted enables both; an empty list renders no panels. */
  modes?: readonly ConsoleMode[];
  /** 受控模式，配合 onModeChange 写回。Controlled panel. */
  mode?: ConsoleMode;
  /** Initial uncontrolled mode. Defaults to VikingBot ('conversation'). */
  defaultMode?: ConsoleMode;
  /** 报告模式切换，受控时由宿主更新 mode。Write back the selected mode. */
  onModeChange?: (mode: ConsoleMode) => void;
  /** 任务查询适配、宿主追踪任务与通知文案定制。Task polling service, host-tracked tasks, and notice overrides. */
  tasks?: ConsoleTaskOptions;
  /** 配置命令执行、历史记录和文件导入交互。Command execution, history, and import adapters. */
  commandOptions?: ConsoleCommandOptions;
}

/** 托管对话。服务负责消息与发送，宿主仍可提供插槽。 */
interface ManagedConversation {
  /** 原生服务可省略。自定义 service 的引用应保持稳定。Keep service stable within a scope. */
  chatOptions?: ConsoleChatOptions;
  /** 托管时由服务控制消息、发送、流式状态与中止。Use slots and display options, omit messages, onSend and request state. */
  conversation?: ManagedView;
}

/** 宿主提供消息或发送行为，不再配置托管服务。 */
type HostChatKey = 'activation' | 'scopeKey';
interface HostConversation {
  /** 自有消息只保留启用流程及其作用域。Host transcripts cannot install managed chat services. */
  chatOptions?: Pick<ConsoleChatOptions, HostChatKey> & {
    [K in Exclude<keyof ConsoleChatOptions, HostChatKey>]?: never;
  };
  /** 空消息数组也会退出托管。An empty message list is host-owned. */
  // A dynamic route can switch between managed and read-only history.
  conversation: HostView | ManagedView;
}

export type ConsoleProps = ConsoleBaseProps &
  ConsoleModeControl &
  (HostConversation | ManagedConversation);

interface ConsoleBaseProps extends ConsoleOptions, RootAttributes {
  /** 覆盖工具栏和区块界面，聊天内部使用 conversation.slots。Block-level layout overrides. */
  slots?: ConsoleSlots;
  /** 对话、命令、会话和任务通知共用的资源导航。Handles resource links across both modes and task notices. */
  onOpenUri?: (uri: string) => void;
}

/** Terminal state with recall history separate from execution records. */
export interface ConsoleState {
  records: readonly CommandConsoleRecord[];
  history: readonly ConsoleHistoryEntry[];
  command: string;
  conversationDraft: string;
  isExecuting: boolean;
  error?: unknown;
  failedCommand?: string;
}

/** Data and operations available independently of Console's view. */
export interface ConsoleResult extends ConsoleState {
  mode: ConsoleMode | undefined;
  commands: readonly CommandConsoleCommandDefinition[];
  setMode: (mode: ConsoleMode) => void;
  setCommand: (command: string) => void;
  setConversationDraft: (draft: SetStateAction<string>) => void;
  execute: (command?: string) => Promise<void>;
  retry: () => Promise<void>;
  cancel: () => void;
  clear: () => void;
}
