import type { ManagedView } from './managed-view.js';
import type { RootAttributes } from '../../shared/root-attributes.js';
import type {
  ConsoleTaskService,
  ConsoleTaskTrackingHandle,
  ConsoleTrackedTaskReference,
} from './task-tracking-types.js';
import type { ErrorFallback } from '../../shared/error-boundary/types.js';
import type { Locale } from '../../shared/locale.js';
import type { ReactNode, Ref, SetStateAction } from 'react';
import type { OvRequestOptions } from '../../client/types.js';
import type {
  UseVikingBotChatOptions,
  VikingBotChatService,
  VikingBotSessionService,
} from './chat/types.js';
import type {
  CommandConsoleCommandDefinition,
  CommandConsoleCommandGroup,
  CommandConsoleRecordContent,
  CommandConsoleLabels,
  CommandConsoleQuickCommand,
  CommandConsoleRecord,
} from '../../components/command-console/index.js';
import type {
  VikingBotLabels,
  VikingBotProps,
  VikingBotReference,
  VikingBotReferences,
} from '../../components/viking-bot/index.js';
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
  /** 替换 Bot 启用页的媒体、标题和说明，不含按钮；undefined 使用默认内容，null 隐藏介绍。Replaces activation media and copy, excluding actions; undefined uses the default, null hides the introduction. */
  activationIntro?: ReactNode;
  /** Product-specific billing or prerequisite controls next to Enable. */
  activationActions?: ReactNode;
  conversationContext?: ReactNode;
  commandHelp?: ReactNode;
}

export type { ConsoleExternalTaskNotice } from './task-tracking-types.js';

export interface ConsoleLabels {
  /** Conversation welcome description. */
  description?: string;
  /** Bot 启用页的默认标题，空字符串隐藏。Default activation heading; an empty string hides it. */
  activationTitle?: string;
  /** Bot 启用页的默认说明，空字符串隐藏。Default activation description; an empty string hides it. */
  activationDescription?: string;
  conversation?: string;
  command?: string;
  clear?: string;
  history?: string;
  emptyHistory?: string;
  mode?: string;
  commandConsole?: CommandConsoleLabels;
  vikingBot?: VikingBotLabels;
}

/** 自定义对话服务，最少实现 createSession 和 stream。Add session history methods only when needed. */
export interface ConsoleChatService
  extends VikingBotChatService, VikingBotSessionService {}

/** Options for managed chat. Omit service for the native client. */
export type ConsoleChatOptions = Omit<
  UseVikingBotChatOptions,
  'enabled' | 'sessionId' | 'initialMessages' | 'service'
> & {
  /** 自定义服务至少实现 createSession 和 stream，省略则使用原生服务。History also requires listSessions and loadMessages or watchMessages. */
  service?: ConsoleChatService;
  /** Notify the host of a shortcut click while preserving the built-in draft filling. */
  onQuickInputSelect?: VikingBotProps['onQuickInputSelect'];
  /** Gate chat on a host-managed Bot lifecycle. Keep the adapter stable for the current scope. */
  activation?: ConsoleBotActivation;
  /** Disable the Enable action while a host prerequisite is incomplete. */
  activationStartDisabled?: boolean;
  /** Validate an Enable click without entering the activation state; return false to stop. */
  onBeforeActivationStart?: () => boolean;
  /** Report the ready-to-use session and composer state to the host. */
  onSessionStateChange?: (state: {
    id?: string;
    ready: boolean;
    busy: boolean;
  }) => void;
  /** 自定义人工确认交互，传 false 禁用。Override or disable interactive questions. */
  hitl?: import('./hitl/types.js').ConsoleHitlOptions | false;
  /** Set false to hide the built-in session commit action. */
  memoryCommit?: false;
  /** Control selected references while Console loads the picker tree and search. Console notifies the host to remove submitted references and clears selection when resetting the conversation. */
  referenceSelection?: Pick<VikingBotReferences, 'value' | 'onChange'> & {
    /** Replaces the draft references from a host action while chat is ready and idle. */
    replaceRef?: Ref<(reference: VikingBotReference) => void>;
  };
};

/**
 * 命令模式的宿主覆盖项；记录、输入、提交和命令目录由 Console 管理。
 * Command-mode host overrides; Console owns records, input, submission and the
 * command catalogue.
 */
export interface ConsoleCommandProps {
  /** 点击资源链接时触发；省略时使用 Console 的 `onOpenUri`。 */
  onOpenUri?: (uri: string) => void;
}

export interface ConsoleCommandFiles {
  pickFile: (options: {
    name: string;
    accept?: string;
    signal?: AbortSignal;
  }) => Promise<File | undefined>;
  download: (blob: Blob, filename: string) => void | Promise<void>;
}

export interface ConsoleCommandOptions {
  /** Commands implemented by the host for its own service. Built-in command names take precedence. */
  hostCommands?: readonly (CommandConsoleCommandDefinition & {
    execute: (
      argumentsText: string,
      signal?: AbortSignal,
    ) => Promise<CommandConsoleRecordContent>;
  })[];
  hostCommandGroups?: readonly CommandConsoleCommandGroup[];
  /** Administrator commands require explicit opt-in and server-side authorization. */
  adminCommandsEnabled?: boolean;
  /** Keep scoped command recall when starting a new terminal session. */
  preserveHistoryOnNewSession?: boolean;
  /** Limit the command palette and execution to commands available in the host. */
  allowCommand?: (name: string) => boolean;
  /** The default uses the browser's file picker and downloads. */
  files?: ConsoleCommandFiles;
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

/** Options shared by Console and useConsole. */
export interface ConsoleOptions {
  /** Change with the identity when using dynamic credential/identity functions. */
  scopeKey?: string;
  /** Opt in to browser-local command history. Provide a stable, credential-free key for the environment, library, and user. */
  commandHistoryKey?: string;
  /** Enabled modes, in toolbar order. Omitted enables both; an empty list renders no panels. */
  modes?: readonly ConsoleMode[];
  /** 受控模式，配合 onModeChange 写回。Controlled panel. */
  mode?: ConsoleMode;
  /** Initial uncontrolled mode. Defaults to VikingBot ('conversation'). */
  defaultMode?: ConsoleMode;
  /** 报告模式切换，受控时由宿主更新 mode。Write back the selected mode. */
  onModeChange?: (mode: ConsoleMode) => void;
  /** Task queries use native HTTP by default; hosts can adapt another backend. */
  taskService?: ConsoleTaskService;
  /** 配置命令执行和文件交互。Command execution and file adapters. */
  commandOptions?: ConsoleCommandOptions;
  locale?: Locale;
  /** 覆盖最近的 Provider 请求配置。Request overrides for this Console. */
  requestOptions?: OvRequestOptions;
}

/** 托管对话。服务负责消息与发送，宿主仍可提供插槽。 */
interface ManagedConversation {
  /** 原生服务可省略。自定义 service 的引用应保持稳定。Keep service stable within a scope. */
  chatOptions?: ConsoleChatOptions;
  /** 托管时由服务控制消息、发送、流式状态与中止。Use slots and display options, omit messages, onSend and request state. */
  conversation?: ManagedView;
}

/** 宿主提供消息或发送行为，不再配置托管服务。 */
interface HostConversation {
  /** 宿主管理消息时不要传 service。Omit service for host-owned messages. */
  chatOptions?: Omit<ConsoleChatOptions, 'service'> & { service?: never };
  /** 即使 messages 为空数组也会退出托管。Providing messages or onSend disables managed chat. */
  conversation?: Partial<VikingBotProps>;
}

export type ConsoleProps = ConsoleBaseProps &
  (HostConversation | ManagedConversation);

interface ConsoleBaseProps extends ConsoleOptions, RootAttributes {
  /**
   * 终端空态及有记录时输入框上方的快捷入口，按 name 从命令目录复用说明。
   * 点击原样填入 value 并聚焦，不提交。
   * 未命中的名称跳过，
   * 重复名称只保留首次出现。
   * 省略时使用包含 ov 命令前缀的默认集合；传空数组隐藏快捷入口和内置空态。
   * Terminal shortcuts appear in the empty state and above the input once a
   * record exists. They resolve copy by name from the command catalogue;
   * selection fills value verbatim and focuses without submitting. Unknown
   * names are skipped. Omitted uses the default set with ov command prefixes;
   * an empty array hides the shortcuts and the built-in empty state.
   */
  quickCommands?: readonly CommandConsoleQuickCommand[];
  /**
   * 宿主自己发起的任务，Console 会把它们登记进通知调度并按状态轮询。
   * 与命令、工具调用产生的任务共用同一套去重与生命周期。
   *
   * Tasks the host starts itself. Console registers them with the notice scheduler and
   * polls them by status, sharing de-duplication and lifecycle with command and tool tasks.
   */
  trackedTasks?: readonly ConsoleTrackedTaskReference[];
  /** 兼容的格式和布局设置；文案跟随 i18next。Formatting and layout only; copy follows i18next. */
  locale?: Locale;
  /** Suppress notifications for tasks first registered by a CLI command. */
  commandTaskNotificationsDisabled?: boolean;
  /** 命令模式的覆盖项；省略时命令模式使用 Console 的 `onOpenUri`。 */
  command?: ConsoleCommandProps;
  /** 任务通知定制；省略时按任务状态使用默认标题、说明和按钮。 Per-task notice overrides; omit for defaults. */
  taskNotices?: ConsoleTaskNoticeOptions;
  /** 覆盖工具栏和区块界面，聊天内部使用 conversation.slots。Block-level layout overrides. */
  slots?: ConsoleSlots;
  /** 按需覆盖内置文案。Override individual labels. */
  labels?: ConsoleLabels;
  /** 上报导航意图，由宿主打开资源；对话和命令模式各自可用 `conversation.onOpenUri`、`command.onOpenUri` 覆盖。 */
  onOpenUri?: (uri: string) => void;
  /**
   * 拿到通知调度的操作句柄，用于宿主自己维护进度的任务（例如批量上传）：
   * 登记后用 `update` 推送快照，用 `untrack` 移除。
   *
   * Receives the notice scheduler's handle for tasks whose progress the host owns, such as
   * batch uploads: register with `track`, push snapshots with `update`, remove with
   * `untrack`.
   */
  onTaskTrackingChange?: (
    handle: ConsoleTaskTrackingHandle | undefined,
  ) => void;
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
