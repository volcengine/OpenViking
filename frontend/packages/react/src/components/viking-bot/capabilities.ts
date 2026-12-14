import type { ComponentProps, ReactElement, ReactNode } from 'react';
import type { FileTreeRow } from '../file-tree/index.js';

/** A host-provided prompt. Selecting it fills the draft; it never sends it. */
export interface VikingBotQuickInput {
  id: string;
  label: string;
  prompt: string;
  icon?: ReactNode;
  /** Secondary text shown when the shortcut is hovered or focused. */
  description?: string;
}

/** A selected reference, kept separately from the editable text. */
export interface VikingBotReference {
  uri: string;
  name: string;
  type: 'file' | 'directory';
}

/** The host owns loading, hierarchy expansion and selected references. */
export interface VikingBotReferences {
  rows: readonly FileTreeRow[];
  value: readonly VikingBotReference[];
  onChange: (references: readonly VikingBotReference[]) => void;
  onOpenChange?: (open: boolean) => void;
  onQueryChange?: (query: string) => void;
  onExpand?: (uri: string) => void;
  /** Return the pending work to deduplicate repeated load requests. */
  onLoadMore?: (parentId: string) => unknown;
  /** Return the pending work to deduplicate repeated retries. */
  onRetry?: (parentId?: string) => unknown;
  loading?: boolean;
  error?: string;
}

export interface VikingBotSession {
  id: string;
  title: string;
  /** Whether the session supports persisting a title through the Console provider. */
  canRename?: boolean;
  /** ISO date from the host's session API. Omit when unavailable. */
  updatedAt?: string;
}

/** Session persistence and requests belong to the host. */
export type VikingBotSessions = SessionActions &
  (
    | {
        /** 有列表时显示历史，空数组也保留入口。An empty list still enables history. */
        items: readonly VikingBotSession[];
        /** 回写选择的会话 ID。Write back the selected session ID. */
        onActiveChange: (id: string) => void;
      }
    | {
        /** 省略后只提供新建等操作。Omit to hide the history control. */
        items?: undefined;
        /** 无列表时也可接收托管服务新建的 ID。Optional notification of a new session ID. */
        onActiveChange?: (id: string) => void;
      }
  );

interface SessionActions {
  /** Change this stable key or object reference when the host's account or session service changes. */
  scopeKey?: string | object;
  /** 当前会话 ID，切换时同步更新。Current session ID. */
  activeKey?: string;
  /** Host-provided URI for locating the current session in the file browser. */
  currentUri?: string;
  /** 正在读取历史列表。Fetching session history. */
  loading?: boolean;
  /** 历史列表加载失败的提示。History loading error. */
  error?: string;
  /** 是否还有可加载的历史。More history is available. */
  hasMore?: boolean;
  /** 打开会话列表时触发，可用于首次读取。Called when history opens. */
  onOpenHistory?: () => void;
  /** Abort pending pagination when the panel closes or the session changes. */
  onLoadMore?: (signal: AbortSignal) => unknown;
  /** 新建会话的意图，宿主负责创建或重置。Start a new conversation. */
  onNew: () => void;
  /** Called after the user enters a title. Return false if the change fails. */
  onRename?: (
    id: string,
    title: string,
  ) => Promise<boolean | void> | boolean | void;
  /** Called after the user confirms deletion. Return false if deletion fails. */
  onRemove?: (id: string) => Promise<boolean | void> | boolean | void;
}

export interface VikingBotInputFeatures {
  /** 可点击的快捷输入，默认填入草稿。Shortcuts populate the draft by default. */
  quickInputs?: readonly VikingBotQuickInput[];
  /** 受控资源引用，提交后由宿主清理。The host owns referenced resources. */
  references?: VikingBotReferences;
  /** Override the default draft filling behavior. */
  onQuickInputSelect?: (input: VikingBotQuickInput) => void;
}

export interface VikingBotQuickInputTooltipSlotProps {
  description: string;
  button: ReactElement<ComponentProps<'button'>>;
}
