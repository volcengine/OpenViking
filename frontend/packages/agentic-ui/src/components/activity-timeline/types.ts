/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import type { CSSProperties, ReactNode } from "react";

export type ActivityStatus =
  | "queued"
  | "running"
  | "success"
  | "failed"
  | "declined"
  | "pendingApproval";

export interface BaseActivityItem {
  id: string;
  status: ActivityStatus;
  startedAt?: number;
  completedAt?: number;
  durationMs?: number;
  titleOverride?: ReactNode;
}

export interface ReasoningActivityItem extends BaseActivityItem {
  type: "reasoning";
  summary: string[];
  content?: string[];
  visibility?: "summaryOnly" | "contentAllowed";
}

export type CommandAction =
  | { type: "read"; path: string; name?: string }
  | { type: "listFiles"; path?: string }
  | { type: "search"; query?: string; path?: string }
  | { type: "run"; command: string }
  | { type: "unknown"; command: string };

export interface CommandApproval {
  reason?: string;
  decisions?: Array<"approve" | "approveForSession" | "deny">;
}

export interface CommandExecutionActivityItem extends BaseActivityItem {
  type: "command";
  command: string;
  cwd?: string;
  processId?: string;
  actions: CommandAction[];
  output?: string;
  outputStreamState?: "buffered" | "streaming" | "truncated";
  exitCode?: number;
  approval?: CommandApproval;
}

export interface FileUpdateActivityChange {
  path: string;
  kind: "add" | "update" | "delete";
  diff?: string;
  additions?: number;
  deletions?: number;
}

export interface FileChangeActivityItem extends BaseActivityItem {
  type: "fileChange";
  changes: FileUpdateActivityChange[];
}

export interface McpToolCallActivityItem extends BaseActivityItem {
  type: "mcpToolCall";
  server: string;
  tool: string;
  arguments?: unknown;
  progress?: string[];
  resultPreview?: string;
  error?: string;
}

export interface WebSearchResult {
  title: string;
  url: string;
  snippet?: string;
}

export interface WebSearchActivityItem extends BaseActivityItem {
  type: "webSearch";
  query: string;
  results?: WebSearchResult[];
}

export type AgentActivityItem =
  | ReasoningActivityItem
  | CommandExecutionActivityItem
  | FileChangeActivityItem
  | McpToolCallActivityItem
  | WebSearchActivityItem;

export interface ActivityItemEvent<
  TType extends string = string,
  TPayload = unknown,
> {
  id?: string;
  type: TType;
  label?: ReactNode;
  payload?: TPayload;
  disabled?: boolean;
}

export interface ActivityCustomItem<
  TType extends string = string,
  TPayload = unknown,
> extends BaseActivityItem {
  type: TType;
  payload?: TPayload;
  events?: Array<ActivityItemEvent<string, unknown>>;
  meta?: Record<string, unknown>;
}

export type ActivityTimelineItem =
  | AgentActivityItem
  | ActivityCustomItem<string, unknown>;

export interface ActivityTimelineCallbacks {
  onOpenFile?: (path: string, itemId: string) => void;
  onOpenDiff?: (itemId: string, path?: string) => void;
  onOpenTerminal?: (itemId: string, processId?: string) => void;
  onApproveCommand?: (itemId: string, scope: "once" | "session") => void;
  onDenyCommand?: (itemId: string) => void;
  onRetry?: (itemId: string) => void;
  onOpenSearchResult?: (result: WebSearchResult, itemId: string) => void;
  onItemEvent?: (
    event: ActivityItemEvent | string,
    item: ActivityTimelineItem,
    payload?: unknown,
  ) => void;
}

export interface ActivityToolDisclosureProps {
  id: string;
  status: ActivityStatus;
  icon?: ReactNode;
  title: ReactNode;
  detail?: ReactNode;
  trailing?: ReactNode;
  expanded?: boolean;
  defaultExpanded?: boolean;
  disabled?: boolean;
  onExpandedChange?: (expanded: boolean) => void;
}

export interface ActivityStatusIconProps {
  status: ActivityStatus;
}

export interface ActivityInlineCodeProps {
  children: ReactNode;
  className?: string;
}

export interface ActivityShellBlockProps {
  command: string;
  output?: string;
  status: ActivityStatus;
  maxOutputLines?: number;
  label?: ReactNode;
  emptyOutput?: ReactNode;
}

export interface ActivityFileDiffStatsProps {
  additions?: number;
  deletions?: number;
}

export interface ActivityTimelineRenderPrimitives {
  ActivityToolDisclosure: (props: ActivityToolDisclosureProps) => ReactNode;
  ActivityStatusIcon: (props: ActivityStatusIconProps) => ReactNode;
  ActivityInlineCode: (props: ActivityInlineCodeProps) => ReactNode;
  ActivityShellBlock: (props: ActivityShellBlockProps) => ReactNode;
  ActivityFileDiffStats: (props: ActivityFileDiffStatsProps) => ReactNode;
}

export interface ActivityItemRenderContext<
  TItem extends ActivityTimelineItem = ActivityTimelineItem,
> {
  item: TItem;
  status: ActivityStatus;
  expanded: boolean;
  setExpanded: (expanded: boolean) => void;
  emit: (event: ActivityItemEvent | string, payload?: unknown) => void;
  callbacks: ActivityTimelineCallbacks;
  maxOutputLines: number;
  components: ActivityTimelineRenderPrimitives;
}

export type ActivityItemRendererFn<
  TItem extends ActivityTimelineItem = ActivityTimelineItem,
> = (context: ActivityItemRenderContext<TItem>) => ReactNode;

export type ActivityItemRendererMap = Record<string, ActivityItemRendererFn>;

export interface ActivityTimelineProps extends ActivityTimelineCallbacks {
  items: ActivityTimelineItem[];
  renderers?: ActivityItemRendererMap;
  expandedItemIds?: string[];
  defaultExpandedItemIds?: string[];
  onExpandedItemIdsChange?: (ids: string[]) => void;
  density?: "compact" | "comfortable";
  defaultCollapseCompleted?: boolean;
  defaultExpanded?: boolean;
  durationMs?: number;
  statusLabel?: string;
  maxOutputLines?: number;
  className?: string;
  style?: CSSProperties;
  empty?: ReactNode;
}

export interface SimpleTimelineItem {
  /** Stable, unique stage identity. */
  id: string;
  status: ActivityStatus | (string & {});
  title: ReactNode;
  content?: ReactNode;
  /** Accessible status name; defaults to the localized preset or custom status. */
  statusLabel?: string;
  className?: string;
  style?: CSSProperties;
}

export interface SimpleTimelineProps {
  items: readonly SimpleTimelineItem[];
  /** Return undefined for the default icon, or null to leave the icon space empty. */
  renderIcon?: (item: SimpleTimelineItem, index: number) => ReactNode;
  className?: string;
  style?: CSSProperties;
  empty?: ReactNode;
}
