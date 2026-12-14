import type {
  TaskReference,
  TaskService,
} from '../../../shared/task-tracking/types.js';
import type { OvRequestOptions } from '../../../client/types.js';
import type { Locale } from '../../../shared/locale.js';
import type {
  VikingBotMessage,
  VikingBotMessagePart,
  VikingBotStreamingState,
  VikingBotDraft,
} from '../../../components/viking-bot/model.js';
import type { CommitResult } from './memory-commit-recovery.js';
import type { VikingBotSession } from '../../../components/viking-bot/capabilities.js';

/** Normalized protocol events. Host adapters keep TOP/MA details outside the UI package. */
export type VikingBotChatEvent = { sourceEventId?: string } & (
  | { type: 'reasoning'; text: string; delta: boolean; id?: string }
  | { type: 'text'; text: string; delta: boolean }
  | { type: 'iteration'; iteration: number }
  | { type: 'tool'; part: Extract<VikingBotMessagePart, { type: 'tool' }> }
  | {
      type: 'tool-result';
      id: string;
      output: string;
      isError?: boolean;
      memoryWritten?: boolean;
      tasks?: readonly TaskReference[];
    }
  | { type: 'complete'; text?: string }
  | {
      type: 'recovered-history';
      messages: readonly VikingBotMessage[];
      outcome: 'completed' | 'interrupted' | 'failed';
    }
  | { type: 'interrupted' }
);

export interface VikingBotChatInput extends VikingBotDraft {
  sessionId: string;
  text: string;
}

export interface VikingBotAttachmentUpload {
  /** File picker accept filter; the adapter still validates files, including drops. */
  accept?: string;
  /** Uploads a file and returns the identifier to pass to the chat service. */
  upload: (file: File, signal: AbortSignal) => Promise<string>;
}

/** All methods receive the operation's signal; adapters must stop when it aborts. */
export interface VikingBotChatService {
  /** 逐条返回对话事件，收到取消信号时停止。Yield events until completion or abort. */
  stream: (
    input: VikingBotChatInput,
    signal: AbortSignal,
    /** Report acceptance of this input before any response events are available. */
    onAccepted?: () => void,
  ) => AsyncIterable<VikingBotChatEvent>;
  /** 创建会话并返回稳定的 id 和标题。Return a stable ID and title for the new session. */
  createSession: (signal: AbortSignal) => Promise<VikingBotSession>;
  /** Omit for a single conversation without history. watchMessages also supplies history. */
  loadMessages?: (
    id: string,
    signal: AbortSignal,
  ) => Promise<readonly VikingBotMessage[]>;
  /** Read history and continue following any turn that was already running. */
  watchMessages?: (
    id: string,
    signal: AbortSignal,
  ) => AsyncIterable<{
    messages: readonly VikingBotMessage[];
    status: 'streaming' | 'idle';
    responseComplete?: boolean;
    /** Persisted events confirm the latest historical reply finished normally. */
    restoredResponseComplete?: boolean;
  }>;
  /** Enables the built-in attachment picker when Console owns the draft. */
  attachmentUpload?: VikingBotAttachmentUpload;
  /** Omit when the backend already persists chat, as in the commercial service. */
  saveMessage?: (
    id: string,
    message: VikingBotMessage,
    signal: AbortSignal,
  ) => Promise<void>;
  /** Read the current submission task, if it covers the latest messages. */
  getSessionCommitTask?: (
    id: string,
    signal: AbortSignal,
  ) => Promise<TaskReference | undefined>;
  /** Submit the conversation for asynchronous memory extraction. */
  commitSession?: (
    id: string,
    signal: AbortSignal,
  ) => Promise<
    | { status: 'accepted'; taskId: string }
    | { status: 'skipped'; reason?: string }
  >;
  /** 请求中断指定会话，返回是否中断。Interrupt a session and report its outcome. */
  interrupt?: (
    id: string,
    signal: AbortSignal,
  ) => Promise<{ interrupted: boolean }>;
  /** Omit when the backend cannot append input to an active streaming turn. */
  steer?: (
    input: VikingBotChatInput,
    signal: AbortSignal,
  ) => Promise<{ accepted: boolean }>;
}

export interface VikingBotSessionService extends Pick<
  VikingBotChatService,
  'createSession'
> {
  /** Optional history list. Console also requires loadMessages or watchMessages for navigation. */
  listSessions?: (signal: AbortSignal) => Promise<readonly VikingBotSession[]>;
  /** Omit to hide deletion. */
  removeSession?: (id: string, signal: AbortSignal) => Promise<void>;
  /** Omit when the service cannot persist a session title. */
  renameSession?: (
    id: string,
    title: string,
    signal: AbortSignal,
  ) => Promise<void>;
}

export interface VikingBotHookOptions {
  /** 日期、数字与布局使用的区域设置，文案由 i18n 控制。Formatting locale, separate from translation. */
  locale?: Locale;
  /** False keeps the hook inert, including initial history/list requests. */
  enabled?: boolean;
  /** Change alongside a function-valued identity when switching accounts. */
  scopeKey?: string;
  /** 局部覆盖请求配置。Overrides for chat requests. */
  requestOptions?: OvRequestOptions;
}

export interface UseVikingBotChatOptions extends VikingBotHookOptions {
  /** Adapts task queries; native HTTP is the default. Shared by Console when omitted. */
  taskService?: TaskService;
  sessionId?: string;
  initialMessages?: readonly VikingBotMessage[];
  /** Defaults to false. Persistence also requires service.saveMessage. */
  persistenceDisabled?: boolean;
  service?: VikingBotChatService;
  /** Opt in to session lifecycle commits with a stable, credential-free scope for page-exit recovery. */
  autoMemoryCommit?: { recoveryKey: string };
}

export interface VikingBotChatState {
  /** Draft ownership changes on every history load, even for the same session ID. */
  historyKey?: object;
  /** Live reply outcome: true for completion, false while underway or stopped, and undefined for loaded history. */
  responseComplete?: boolean;
  /** Completion of a reply loaded from history. */
  restoredResponseComplete?: boolean;
  sessionId?: string;
  messages: readonly VikingBotMessage[];
  streaming?: VikingBotStreamingState;
  status: 'idle' | 'loading' | 'streaming' | 'error';
  /** A follow-up is awaiting acceptance; the original stream remains active. */
  isSubmitting: boolean;
  error?: Error;
  /** Persistence failure never changes a completed response into a failed send. */
  persistenceError?: Error;
  memoryCommit?: { result?: CommitResult };
}

export interface VikingBotChatResult extends VikingBotChatState {
  /** Resolved request lifetime shared with managed attachment uploads. */
  signal?: AbortSignal;
  /** True only when this service supplies an actual interrupt operation. */
  canInterrupt: boolean;
  canSteer: boolean;
  /** Commits the current session after its pending message writes finish. */
  commitSession?: (
    id: string,
    signal: AbortSignal,
    options?: { retryUnconfirmed?: boolean },
  ) => Promise<CommitResult>;
  retryMemoryCommit?: (taskId: string, taskMissing?: boolean) => Promise<void>;
  getSessionCommitTask?: VikingBotChatService['getSessionCommitTask'];
  /** For a new turn, the optional callback runs once the stream acknowledges the input. */
  send: (
    input: string | VikingBotDraft,
    onDelivered?: () => void,
  ) => Promise<boolean>;
  abort: () => Promise<void>;
  reset: (options?: { skipAutoCommit?: boolean }) => void;
  /** Submits the current session when leaving the conversation panel. */
  leaveConversation?: () => void;
  selectSession: (sessionId: string) => void;
  reload: () => Promise<void>;
  setMessages: (messages: readonly VikingBotMessage[]) => void;
}

export interface UseVikingBotSessionsOptions extends VikingBotHookOptions {
  service?: VikingBotSessionService;
}

export interface VikingBotSessionsState {
  sessions: readonly VikingBotSession[];
  isLoading: boolean;
  error?: Error;
}

export interface VikingBotSessionsResult extends VikingBotSessionsState {
  refresh: () => Promise<void>;
  create: () => Promise<VikingBotSession | undefined>;
  remove?: (id: string) => Promise<boolean>;
  rename?: (id: string, title: string) => Promise<boolean>;
}
