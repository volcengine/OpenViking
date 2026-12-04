import type { TrackedTask } from '../../shared/task-tracking/types.js';
import type {
  ConsoleTaskService,
  ConsoleTaskTrackingHandle,
  ConsoleTrackedTaskReference,
} from './task-tracking-types.js';
export type {
  ConsoleTaskService,
  ConsoleTaskTrackingHandle,
  ConsoleTrackedTaskReference,
} from './task-tracking-types.js';
export type {
  TaskSnapshot as ConsoleTaskSnapshot,
  TrackedTask as ConsoleTrackedTask,
} from '../../shared/task-tracking/types.js';
import type { ErrorFallback } from '../../shared/error-boundary/types.js';
import type { Locale } from '../../shared/locale.js';
import type { HTMLAttributes, ReactNode, Ref, SetStateAction } from 'react';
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

/**
 * 任务通知上的一个操作。宿主提供按钮的含义，组件库只负责摆放与点击。
 *
 * One action on a task notice. The host owns what the button means; the library only
 * places it and forwards the click.
 */
export interface ConsoleTaskNoticeAction {
  /** 同一任务内唯一。Unique within one task. */
  id: string;
  label: string;
  /** 主要操作用主色按钮。Primary actions use the filled button. */
  primary?: boolean;
  /** 操作执行后关闭当前通知。Dismiss this notice after running the action. */
  dismissOnClick?: boolean;
}

/**
 * 任务通知的渲染覆盖项。省略时按任务状态使用默认标题、说明和按钮。
 *
 * 宿主可用它替换任意一项；返回 `undefined` 的字段沿用默认值。
 *
 * Per-task overrides for a task notice. Omit to use the defaults derived from the task
 * status; a field resolved to `undefined` keeps the default.
 */
export interface ConsoleTaskNoticeContent {
  title?: ReactNode;
  /** 说明文字，显示在标题下方。Description shown under the title. */
  description?: ReactNode;
  /** 操作按钮；返回空数组时不显示操作区。Actions; an empty array hides the action area. */
  actions?: readonly ConsoleTaskNoticeAction[];
  /** Whether to show the resource URI in the notice body. Defaults to true. */
  showResourceUri?: boolean;
}

export interface ConsoleTaskNoticeContext {
  /** 当前语言，宿主据此给出与界面一致的文案。 Current locale, so host copy matches the UI. */
  locale: Locale;
  /** 任务快照，含状态、阶段、错误与产物 URI。 Task snapshot with status, stage, error and result URI. */
  task: TrackedTask;
  /** 默认文案，便于宿主在自定义标题里复用。 Default copy, so custom titles can reuse it. */
  defaults: {
    title: string;
    description: string;
    actions: readonly ConsoleTaskNoticeAction[];
  };
}

/**
 * 任务通知定制。`content` 按任务返回覆盖项；`onAction` 接收宿主自己声明的操作。
 *
 * Task notice customization. `content` returns overrides per task; `onAction` receives the
 * actions the host declared.
 */
export interface ConsoleTaskNoticeOptions {
  /** Resolves a display key shared by equivalent task notices. */
  getKey?: (task: TrackedTask) => string;
  /** Return true when the host owns display of this task. */
  delegate?: (task: TrackedTask) => boolean;
  /** Return null to hide this notice while continuing to track its task. */
  content?: (
    context: ConsoleTaskNoticeContext,
  ) => ConsoleTaskNoticeContent | null | undefined;
  onAction?: (actionId: string, task: TrackedTask) => void;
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
  /** 终端空态标题，转交 CommandConsole 的 `emptyTitle`。Terminal empty-state heading, mapped to CommandConsole `emptyTitle`. */
  commandTitle?: string;
  /** 终端空态说明，转交 CommandConsole 的 `emptyDescription`。Terminal empty-state description, mapped to CommandConsole `emptyDescription`. */
  commandDescription?: string;
  /** 快捷命令引导文案，转交 CommandConsole 的 `quickStart`。Quick-command label, mapped to CommandConsole `quickStart`. */
  quickStart?: string;
  mode?: string;
  commandConsole?: CommandConsoleLabels;
  vikingBot?: VikingBotLabels;
}

/** Request and persistence options for Console's built-in conversation. */
export type ConsoleChatOptions = Omit<
  UseVikingBotChatOptions,
  'enabled' | 'sessionId' | 'initialMessages'
> & {
  service?: VikingBotChatService & VikingBotSessionService;
  /** Notify the host of a shortcut click while preserving the built-in draft filling. */
  onQuickInputSelect?: VikingBotProps['onQuickInputSelect'];
  /** Gate chat on a host-managed Bot lifecycle. Keep the adapter stable for the current scope. */
  activation?: ConsoleBotActivation;
  /** Disable the Enable action while a host prerequisite is incomplete. */
  isActivationStartDisabled?: boolean;
  /** Validate an Enable click without entering the activation state; return false to stop. */
  onBeforeActivationStart?: () => boolean;
  /** Report the ready-to-use session and composer state to the host. */
  onSessionStateChange?: (state: {
    id?: string;
    isReady: boolean;
    isBusy: boolean;
  }) => void;
  hitl?: import('./hitl/types.js').ConsoleHitlOptions | false;
  /** Set false to hide the built-in session commit action. */
  memoryCommit?: false;
  /** Control selected references while Console loads the picker tree and search. Console notifies the host to remove submitted references and clears selection when resetting the conversation. */
  referenceSelection?: Pick<VikingBotReferences, 'selected' | 'onChange'> & {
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
  allowAdminCommands?: boolean;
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
  /** Task queries use native HTTP by default; hosts can adapt another backend. */
  taskService?: ConsoleTaskService;
  commandOptions?: ConsoleCommandOptions;
  locale?: Locale;
  /** Enabled modes, in toolbar order. Omitted enables both; an empty list renders no panels. */
  modes?: readonly ConsoleMode[];
  mode?: ConsoleMode;
  /** Initial uncontrolled mode. Defaults to VikingBot ('conversation'). */
  defaultMode?: ConsoleMode;
  /** Change with the identity when using dynamic credential/identity functions. */
  scopeKey?: string;
  /** Opt in to browser-local command history. Provide a stable, credential-free key for the environment, library, and user. */
  commandHistoryKey?: string;
  onModeChange?: (mode: ConsoleMode) => void;
  requestOptions?: OvRequestOptions;
}

export interface ConsoleProps
  extends
    ConsoleOptions,
    Omit<HTMLAttributes<HTMLDivElement>, 'onSelect' | 'children'> {
  /** 兼容的格式和布局设置；文案跟随 i18next。Formatting and layout only; copy follows i18next. */
  locale?: Locale;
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
  /** Suppress notifications for tasks first registered by a CLI command. */
  hideCommandTaskNotifications?: boolean;
  /** Native chat by default. Supply a stable service to adapt a non-native backend. */
  chatOptions?: ConsoleChatOptions;
  /** Host-owned conversation state/capabilities. Omit draft callbacks to use Console's local draft. */
  conversation?: Partial<VikingBotProps>;
  /** 命令模式的覆盖项；省略时命令模式使用 Console 的 `onOpenUri`。 */
  command?: ConsoleCommandProps;
  /** 任务通知定制；省略时按任务状态使用默认标题、说明和按钮。 Per-task notice overrides; omit for defaults. */
  taskNotices?: ConsoleTaskNoticeOptions;
  /**
   * 宿主自己发起的任务，Console 会把它们登记进通知调度并按状态轮询。
   * 与命令、工具调用产生的任务共用同一套去重与生命周期。
   *
   * Tasks the host starts itself. Console registers them with the notice scheduler and
   * polls them by status, sharing de-duplication and lifecycle with command and tool tasks.
   */
  trackedTasks?: readonly ConsoleTrackedTaskReference[];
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
  slots?: ConsoleSlots;
  labels?: ConsoleLabels;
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
