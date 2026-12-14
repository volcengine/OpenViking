/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
"use client";
import { useConfig } from "../config-provider";

import clsx from "clsx";
import {
  ChevronRight,
  Code2,
  Copy,
  ExternalLink,
  FolderTree,
  Globe2,
  PencilLine,
  Search,
  SquareTerminal,
  Wrench,
} from "lucide-react";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";

import { useT, type TFunction } from "../../i18n";
import { ActivityStatusIcon } from "./ActivityStatusIcon";
import { SimpleTimeline } from "./SimpleTimeline";
import type {
  ActivityFileDiffStatsProps,
  ActivityInlineCodeProps,
  ActivityCustomItem,
  ActivityItemEvent,
  ActivityItemRenderContext,
  ActivityItemRendererMap,
  ActivityShellBlockProps,
  ActivityStatus,
  ActivityTimelineCallbacks,
  ActivityTimelineProps,
  ActivityTimelineItem,
  ActivityTimelineRenderPrimitives,
  ActivityToolDisclosureProps,
  CommandAction,
  CommandExecutionActivityItem,
  FileChangeActivityItem,
  FileUpdateActivityChange,
  McpToolCallActivityItem,
  ReasoningActivityItem,
  WebSearchActivityItem,
  WebSearchResult,
} from "./types";

export { ActivityStatusIcon } from "./ActivityStatusIcon";

const DEFAULT_OUTPUT_LINES = 12;

type ActivityTimelineEntry =
  | ActivityTimelineItem
  | {
      id: string;
      type: "commandRunGroup";
      items: CommandExecutionActivityItem[];
    };

/**
 * Map from the discriminated `ActivityStatus` to the sub-key inside
 * `activityTimeline.status.*` — kept out of `t` so the resolver is a plain
 * dotted-path lookup instead of a switch.
 */
const STATUS_KEY: Record<ActivityStatus, string> = {
  queued: "queued",
  running: "running",
  success: "success",
  failed: "failed",
  declined: "declined",
  pendingApproval: "pendingApproval",
};

export const ActivityTimeline = Object.assign(ActivityTimelineRoot, {
  SimpleTimeline,
});

function ActivityTimelineRoot({
  items,
  density = "comfortable",
  defaultCollapseCompleted = true,
  defaultExpanded,
  durationMs,
  statusLabel,
  maxOutputLines = DEFAULT_OUTPUT_LINES,
  renderers,
  expandedItemIds,
  defaultExpandedItemIds,
  onExpandedItemIdsChange,
  className,
  style,
  empty = null,
  ...callbacks
}: ActivityTimelineProps) {
  const agenticConfig = useConfig();
  const prefixCls = agenticConfig.getPrefixCls("activity");

  const t = useT("activityTimeline");
  const [expanded, setExpanded] = useState(() =>
    getProcessDefaultExpanded(items, defaultCollapseCompleted, defaultExpanded),
  );
  const userTouchedRef = useRef(false);
  const processStatus = getProcessStatus(items);
  const resolvedDurationMs = durationMs ?? getTotalDuration(items);
  const resolvedStatusLabel =
    statusLabel ?? t(`status.${STATUS_KEY[processStatus]}`);
  const groupCommandRuns = !renderers?.command;
  const entries = useMemo(
    () => groupActivityEntries(items, { groupCommandRuns }),
    [groupCommandRuns, items],
  );
  const mergedRenderers = useMemo(
    () => ({
      ...builtInActivityItemRenderers,
      ...renderers,
    }),
    [renderers],
  );
  const [internalExpandedItemIds, setInternalExpandedItemIds] = useState(
    () => new Set(defaultExpandedItemIds ?? []),
  );
  const expandedItemIdSet = useMemo(
    () => new Set(expandedItemIds ?? Array.from(internalExpandedItemIds)),
    [expandedItemIds, internalExpandedItemIds],
  );
  const setItemExpanded = useCallback(
    (itemId: string, nextExpanded: boolean) => {
      const nextIds = new Set(expandedItemIdSet);
      if (nextExpanded) {
        nextIds.add(itemId);
      } else {
        nextIds.delete(itemId);
      }
      const nextIdList = Array.from(nextIds);
      if (expandedItemIds === undefined) {
        setInternalExpandedItemIds(nextIds);
      }
      onExpandedItemIdsChange?.(nextIdList);
    },
    [expandedItemIdSet, expandedItemIds, onExpandedItemIdsChange],
  );

  useEffect(() => {
    if (userTouchedRef.current) {
      return;
    }
    setExpanded(
      getProcessDefaultExpanded(
        items,
        defaultCollapseCompleted,
        defaultExpanded,
      ),
    );
  }, [items, defaultCollapseCompleted, defaultExpanded]);

  if (!items.length) {
    return empty;
  }

  function toggleExpanded() {
    userTouchedRef.current = true;
    setExpanded((current) => !current);
  }

  return (
    <section
      className={clsx(
        `${prefixCls}-activityTimeline`,
        `${prefixCls}-activityTimeline--${density}`,
        className,
      )}
      data-status={processStatus}
      style={style}
    >
      <button
        className={`${prefixCls}-processToggle`}
        type="button"
        onClick={toggleExpanded}
        aria-expanded={expanded}
      >
        <span>{resolvedStatusLabel}</span>
        {resolvedDurationMs != null && (
          <span className={`${prefixCls}-processToggle__duration`}>
            {formatProcessDuration(resolvedDurationMs)}
          </span>
        )}
        <ChevronRight
          aria-hidden
          className={clsx(
            `${prefixCls}-processToggle__chevron`,
            expanded && `${prefixCls}-processToggle__chevron--expanded`,
          )}
          size={18}
        />
      </button>
      <div className={`${prefixCls}-processRule`} />
      {expanded && (
        <div className={`${prefixCls}-processBody`}>
          {entries.map((entry) =>
            isCommandRunGroupEntry(entry) ? (
              <CommandRunGroup
                expanded={expandedItemIdSet.has(entry.id)}
                item={entry}
                key={entry.id}
                maxOutputLines={maxOutputLines}
                onExpandedChange={(nextExpanded) =>
                  setItemExpanded(entry.id, nextExpanded)
                }
              />
            ) : (
              <ActivityItemRenderer
                callbacks={callbacks}
                defaultCollapseCompleted={defaultCollapseCompleted}
                expanded={expandedItemIdSet.has(entry.id)}
                item={entry}
                key={entry.id}
                maxOutputLines={maxOutputLines}
                onExpandedChange={(nextExpanded) =>
                  setItemExpanded(entry.id, nextExpanded)
                }
                renderers={mergedRenderers}
              />
            ),
          )}
        </div>
      )}
    </section>
  );
}

export interface ActivityItemRendererProps {
  item: ActivityTimelineItem;
  callbacks?: ActivityTimelineCallbacks;
  defaultCollapseCompleted?: boolean;
  expanded?: boolean;
  maxOutputLines?: number;
  onExpandedChange?: (expanded: boolean) => void;
  renderers?: ActivityItemRendererMap;
}

export function ActivityItemRenderer({
  item,
  callbacks = {},
  expanded = false,
  maxOutputLines = DEFAULT_OUTPUT_LINES,
  onExpandedChange,
  renderers,
}: ActivityItemRendererProps) {
  const renderer = renderers?.[item.type] ?? fallbackActivityItemRenderer;
  const context = createActivityItemRenderContext({
    callbacks,
    expanded,
    item,
    maxOutputLines,
    setExpanded: onExpandedChange ?? noop,
  });

  return <>{renderer(context)}</>;
}

const builtInActivityItemRenderers: ActivityItemRendererMap = {
  command: (context) =>
    isCommandExecutionActivityItem(context.item) ? (
      <CommandExecutionItem
        callbacks={context.callbacks}
        emit={context.emit}
        expanded={context.expanded}
        item={context.item}
        maxOutputLines={context.maxOutputLines}
        onExpandedChange={context.setExpanded}
      />
    ) : (
      fallbackActivityItemRenderer(context)
    ),
  fileChange: (context) =>
    isFileChangeActivityItem(context.item) ? (
      <FileChangeItem
        callbacks={context.callbacks}
        emit={context.emit}
        expanded={context.expanded}
        item={context.item}
        onExpandedChange={context.setExpanded}
      />
    ) : (
      fallbackActivityItemRenderer(context)
    ),
  mcpToolCall: (context) =>
    isMcpToolCallActivityItem(context.item) ? (
      <McpToolCallItem
        expanded={context.expanded}
        item={context.item}
        onExpandedChange={context.setExpanded}
      />
    ) : (
      fallbackActivityItemRenderer(context)
    ),
  reasoning: (context) =>
    isReasoningActivityItem(context.item) ? (
      <ReasoningItem item={context.item} />
    ) : (
      fallbackActivityItemRenderer(context)
    ),
  webSearch: (context) =>
    isWebSearchActivityItem(context.item) ? (
      <WebSearchItem
        callbacks={context.callbacks}
        emit={context.emit}
        expanded={context.expanded}
        item={context.item}
        onExpandedChange={context.setExpanded}
      />
    ) : (
      fallbackActivityItemRenderer(context)
    ),
};

function createActivityItemRenderContext({
  callbacks,
  expanded,
  item,
  maxOutputLines,
  setExpanded,
}: {
  callbacks: ActivityTimelineCallbacks;
  expanded: boolean;
  item: ActivityTimelineItem;
  maxOutputLines: number;
  setExpanded: (expanded: boolean) => void;
}): ActivityItemRenderContext {
  return {
    callbacks,
    components: activityTimelineRenderPrimitives,
    emit: (event, payload) => emitItemEvent(callbacks, item, event, payload),
    expanded,
    item,
    maxOutputLines,
    setExpanded,
    status: item.status,
  };
}

function fallbackActivityItemRenderer(context: ActivityItemRenderContext) {
  const { item } = context;

  return (
    <ActivityToolDisclosure
      detail={<FallbackActivityItemDetails context={context} />}
      expanded={context.expanded}
      id={item.id}
      icon={<Code2 aria-hidden size={16} />}
      onExpandedChange={context.setExpanded}
      status={item.status}
      title={item.titleOverride ?? item.type}
    />
  );
}

function FallbackActivityItemDetails({
  context,
}: {
  context: ActivityItemRenderContext;
}) {
  const agenticConfig = useConfig();
  const prefixCls = agenticConfig.getPrefixCls("activity");

  const { item } = context;
  const customItem = item as ActivityCustomItem<string, unknown>;
  const entries = (
    [
      ["payload", customItem.payload],
      ["meta", customItem.meta],
    ] as Array<[string, unknown]>
  ).filter(([, value]) => value !== undefined);

  return (
    <div className={`${prefixCls}-toolDetails`}>
      {entries.length > 0 ? (
        entries.map(([label, value]) => (
          <KeyValue key={String(label)} label={label}>
            <pre className={`${prefixCls}-jsonBlock`}>
              {stringifyUnknown(value)}
            </pre>
          </KeyValue>
        ))
      ) : (
        <p className={`${prefixCls}-mutedLine`}>No custom payload.</p>
      )}
      {customItem.events?.length ? (
        <div className={`${prefixCls}-actionList`}>
          {customItem.events.map((event, index) => (
            <button
              className={`${prefixCls}-button`}
              disabled={event.disabled}
              key={event.id ?? `${event.type}-${index}`}
              type="button"
              onClick={() => context.emit(event, event.payload)}
            >
              {event.label ?? event.type}
            </button>
          ))}
        </div>
      ) : null}
    </div>
  );
}

function emitItemEvent(
  callbacks: ActivityTimelineCallbacks,
  item: ActivityTimelineItem,
  event: ActivityItemEvent | string,
  payload?: unknown,
) {
  callbacks.onItemEvent?.(event, item, payload);
}

function noop() {}

export interface ReasoningItemProps {
  item: ReasoningActivityItem;
  defaultCollapseCompleted?: boolean;
}

export function ReasoningItem({ item }: ReasoningItemProps) {
  const agenticConfig = useConfig();
  const prefixCls = agenticConfig.getPrefixCls("activity");

  const showContent =
    item.visibility === "contentAllowed" && Boolean(item.content?.length);
  const lines = [...item.summary, ...(showContent ? (item.content ?? []) : [])];

  if (!lines.length) {
    return null;
  }

  return (
    <div className={`${prefixCls}-reasoningFlow`} data-status={item.status}>
      {lines.map((line, index) => (
        <p className={`${prefixCls}-reasoningText`} key={`${item.id}-${index}`}>
          {renderInlineCode(line)}
        </p>
      ))}
    </div>
  );
}

export interface CommandExecutionItemProps {
  item: CommandExecutionActivityItem;
  callbacks?: ActivityTimelineCallbacks;
  defaultCollapseCompleted?: boolean;
  emit?: (event: ActivityItemEvent | string, payload?: unknown) => void;
  expanded?: boolean;
  maxOutputLines?: number;
  onExpandedChange?: (expanded: boolean) => void;
}

export function CommandExecutionItem({
  item,
  callbacks = {},
  emit,
  expanded,
  maxOutputLines = DEFAULT_OUTPUT_LINES,
  onExpandedChange,
}: CommandExecutionItemProps) {
  const agenticConfig = useConfig();
  const prefixCls = agenticConfig.getPrefixCls("activity");

  const t = useT("activityTimeline");
  const [showFullOutput, setShowFullOutput] = useState(false);
  const actionLines = getCommandActionLines(item.actions, t);
  const isRunCommand = isCommandRunItem(item);
  const showExecutionDetails =
    item.approval || isRunCommand || actionLines.length === 0;
  const outputPreview = useMemo(
    () => splitOutput(item.output, maxOutputLines),
    [item.output, maxOutputLines],
  );
  const visibleOutput =
    showFullOutput || outputPreview.omittedLineCount === 0
      ? (item.output ?? "")
      : outputPreview.preview;

  return (
    <ActivityToolDisclosure
      detail={
        <div className={`${prefixCls}-toolDetails`}>
          {isRunCommand ? (
            <CommandShellBlock item={item} maxOutputLines={maxOutputLines} />
          ) : null}
          {!isRunCommand && actionLines.length > 0 && (
            <OperationLineList lines={actionLines} />
          )}
          {!isRunCommand && showExecutionDetails && (
            <KeyValue label={t("keyValue.command")}>
              <code className={`${prefixCls}-inlineCode`}>{item.command}</code>
            </KeyValue>
          )}
          {!isRunCommand && showExecutionDetails && item.cwd && (
            <KeyValue label={t("keyValue.cwd")}>
              <code className={`${prefixCls}-inlineCode`}>{item.cwd}</code>
            </KeyValue>
          )}
          {!isRunCommand && showExecutionDetails && item.actions.length > 0 && (
            <div
              className={`${prefixCls}-actionList`}
              role="list"
              aria-label={t("aria.parsedCommandActions")}
            >
              {item.actions.map((action, index) => (
                <span role="listitem" key={`${item.id}-action-${index}`}>
                  <CommandActionPill action={action} />
                </span>
              ))}
            </div>
          )}
          {!isRunCommand && showExecutionDetails && item.approval && (
            <ApprovalBlock callbacks={callbacks} emit={emit} item={item} />
          )}
          {!isRunCommand && showExecutionDetails && visibleOutput && (
            <div>
              <pre className={`${prefixCls}-outputBlock`}>{visibleOutput}</pre>
              {outputPreview.omittedLineCount > 0 && !showFullOutput && (
                <button
                  className={`${prefixCls}-linkButton`}
                  type="button"
                  onClick={() => setShowFullOutput(true)}
                >
                  {t("output.showMore", {
                    count: outputPreview.omittedLineCount,
                  })}
                </button>
              )}
            </div>
          )}
          {!isRunCommand && showExecutionDetails && item.exitCode != null && (
            <KeyValue label={t("keyValue.exitCode")}>
              <code className={`${prefixCls}-inlineCode`}>{item.exitCode}</code>
            </KeyValue>
          )}
        </div>
      }
      icon={commandIcon(item.actions)}
      id={item.id}
      expanded={expanded}
      onExpandedChange={onExpandedChange}
      status={item.status}
      title={item.titleOverride ?? getCommandTitle(item, t)}
    />
  );
}

interface CommandRunGroupProps {
  expanded?: boolean;
  item: Extract<ActivityTimelineEntry, { type: "commandRunGroup" }>;
  maxOutputLines?: number;
  onExpandedChange?: (expanded: boolean) => void;
}

function CommandRunGroup({
  expanded,
  item,
  maxOutputLines = DEFAULT_OUTPUT_LINES,
  onExpandedChange,
}: CommandRunGroupProps) {
  const agenticConfig = useConfig();
  const prefixCls = agenticConfig.getPrefixCls("activity");

  const t = useT("activityTimeline");
  const status = getProcessStatus(item.items);

  return (
    <ActivityToolDisclosure
      detail={
        <div className={`${prefixCls}-commandRunList`}>
          {item.items.map((commandItem) => (
            <CommandRunRow
              item={commandItem}
              key={commandItem.id}
              maxOutputLines={maxOutputLines}
            />
          ))}
        </div>
      }
      icon={<SquareTerminal aria-hidden size={16} />}
      id={item.id}
      expanded={expanded}
      onExpandedChange={onExpandedChange}
      status={status}
      title={getCommandRunGroupTitle(item.items, status, t)}
    />
  );
}

function CommandRunRow({
  item,
  maxOutputLines,
}: {
  item: CommandExecutionActivityItem;
  maxOutputLines: number;
}) {
  const agenticConfig = useConfig();
  const prefixCls = agenticConfig.getPrefixCls("activity");

  const t = useT("activityTimeline");
  const [expanded, setExpanded] = useState(false);
  const detailsId = `${item.id}-details`;

  return (
    <div className={`${prefixCls}-commandRunItem`} data-status={item.status}>
      <ActivitySummaryRow
        controlsId={detailsId}
        expanded={expanded}
        expandable
        onExpandedChange={setExpanded}
        title={getCommandRunRowTitle(item, expanded, t)}
        variant="command"
      />
      {expanded && (
        <div id={detailsId}>
          <CommandShellBlock item={item} maxOutputLines={maxOutputLines} />
        </div>
      )}
    </div>
  );
}

function CommandShellBlock({
  item,
  maxOutputLines,
}: {
  item: CommandExecutionActivityItem;
  maxOutputLines: number;
}) {
  return (
    <ActivityShellBlock
      command={item.command}
      maxOutputLines={maxOutputLines}
      output={item.output}
      status={item.status}
    />
  );
}

export function ActivityShellBlock({
  command,
  emptyOutput,
  label,
  maxOutputLines = DEFAULT_OUTPUT_LINES,
  output,
  status,
}: ActivityShellBlockProps) {
  const agenticConfig = useConfig();
  const prefixCls = agenticConfig.getPrefixCls("activity");

  const t = useT("activityTimeline");
  const resolvedEmptyOutput = emptyOutput ?? t("shellBlock.emptyOutput");
  const resolvedLabel = label ?? t("shellBlock.label");
  const outputPreview = splitOutput(output, maxOutputLines);
  const shellText = formatCommandShellText({
    command,
    output: outputPreview.preview,
    status,
    emptyOutput: resolvedEmptyOutput,
    label: resolvedLabel,
    t,
  });

  return (
    <div className={`${prefixCls}-commandShellBlock`}>
      <div className={`${prefixCls}-commandShellBlock__label`}>
        {resolvedLabel}
      </div>
      <pre className={`${prefixCls}-commandShellBlock__command`}>
        $ {command}
      </pre>
      <pre className={`${prefixCls}-commandShellBlock__output`}>
        {outputPreview.preview || resolvedEmptyOutput}
      </pre>
      <button
        className={`${prefixCls}-commandShellBlock__copy`}
        type="button"
        aria-label={t("aria.copyCommandOutput")}
        onClick={() => void navigator.clipboard?.writeText(shellText)}
      >
        <Copy aria-hidden size={16} />
      </button>
      <div
        className={`${prefixCls}-commandShellBlock__status`}
        data-status={status}
      >
        {getCommandShellStatus(status, t)}
      </div>
    </div>
  );
}

export interface FileChangeItemProps {
  item: FileChangeActivityItem;
  callbacks?: ActivityTimelineCallbacks;
  defaultCollapseCompleted?: boolean;
  emit?: (event: ActivityItemEvent | string, payload?: unknown) => void;
  expanded?: boolean;
  onExpandedChange?: (expanded: boolean) => void;
}

export function FileChangeItem({
  item,
  callbacks = {},
  emit,
  expanded,
  onExpandedChange,
}: FileChangeItemProps) {
  const agenticConfig = useConfig();
  const prefixCls = agenticConfig.getPrefixCls("activity");

  const t = useT("activityTimeline");
  return (
    <ActivityToolDisclosure
      detail={
        <div className={`${prefixCls}-fileList`}>
          {item.changes.map((change) => (
            <div
              className={`${prefixCls}-fileRow`}
              key={`${item.id}-${change.path}`}
            >
              <span className={`${prefixCls}-fileRow__icon`} aria-hidden>
                <PencilLine size={16} />
              </span>
              <span className={`${prefixCls}-fileActionLabel`}>
                {getFileChangeDetailLabel(change.kind, item.status, t)}
              </span>
              <button
                className={`${prefixCls}-filePath`}
                type="button"
                onClick={() => {
                  callbacks.onOpenFile?.(change.path, item.id);
                  emit?.("file.open", { path: change.path });
                }}
                title={change.path}
              >
                <span>{basename(change.path)}</span>
              </button>
              <button
                className={`${prefixCls}-fileDiffButton`}
                type="button"
                onClick={() => {
                  callbacks.onOpenDiff?.(item.id, change.path);
                  emit?.("file.diff.open", { path: change.path });
                }}
                aria-label={t("aria.openDiffFor", { path: change.path })}
              >
                <ActivityFileDiffStats
                  additions={change.additions}
                  deletions={change.deletions}
                />
                <span className={`${prefixCls}-fileChangeDot`} aria-hidden />
              </button>
            </div>
          ))}
        </div>
      }
      icon={<PencilLine aria-hidden size={16} />}
      id={item.id}
      expanded={expanded}
      onExpandedChange={onExpandedChange}
      status={item.status}
      title={item.titleOverride ?? <FileChangeTitle item={item} t={t} />}
    />
  );
}

export interface McpToolCallItemProps {
  item: McpToolCallActivityItem;
  defaultCollapseCompleted?: boolean;
  expanded?: boolean;
  onExpandedChange?: (expanded: boolean) => void;
}

export function McpToolCallItem({
  expanded,
  item,
  onExpandedChange,
}: McpToolCallItemProps) {
  const agenticConfig = useConfig();
  const prefixCls = agenticConfig.getPrefixCls("activity");

  const t = useT("activityTimeline");
  return (
    <ActivityToolDisclosure
      detail={
        <div className={`${prefixCls}-toolDetails`}>
          <KeyValue label={t("mcpToolCall.serverLabel")}>
            {item.server}
          </KeyValue>
          <KeyValue label={t("mcpToolCall.toolLabel")}>{item.tool}</KeyValue>
          {item.progress?.length ? (
            <div className={`${prefixCls}-mutedStack`}>
              {item.progress.map((entry, index) => (
                <p key={`${item.id}-progress-${index}`}>{entry}</p>
              ))}
            </div>
          ) : null}
          {item.arguments !== undefined && (
            <pre className={`${prefixCls}-jsonBlock`}>
              {stringifyUnknown(item.arguments)}
            </pre>
          )}
          {item.resultPreview && (
            <div className={`${prefixCls}-resultPreview`}>
              {item.resultPreview}
            </div>
          )}
          {item.error && (
            <div className={`${prefixCls}-errorText`}>{item.error}</div>
          )}
        </div>
      }
      icon={<Wrench aria-hidden size={16} />}
      id={item.id}
      expanded={expanded}
      onExpandedChange={onExpandedChange}
      status={item.status}
      title={
        item.titleOverride ??
        t("mcpToolCall.called", { server: item.server, tool: item.tool })
      }
    />
  );
}

export interface WebSearchItemProps {
  item: WebSearchActivityItem;
  callbacks?: ActivityTimelineCallbacks;
  defaultCollapseCompleted?: boolean;
  emit?: (event: ActivityItemEvent | string, payload?: unknown) => void;
  expanded?: boolean;
  onExpandedChange?: (expanded: boolean) => void;
}

export function WebSearchItem({
  item,
  callbacks = {},
  emit,
  expanded,
  onExpandedChange,
}: WebSearchItemProps) {
  const agenticConfig = useConfig();
  const prefixCls = agenticConfig.getPrefixCls("activity");

  const t = useT("activityTimeline");
  return (
    <ActivityToolDisclosure
      detail={
        <div className={`${prefixCls}-toolDetails`}>
          <p className={`${prefixCls}-mutedLine`}>
            {renderInlineCode(item.query)}
          </p>
          {item.results?.length ? (
            <div className={`${prefixCls}-searchResults`}>
              {item.results.map((result) => (
                <SearchResultRow
                  itemId={item.id}
                  key={`${item.id}-${result.url}`}
                  result={result}
                  onOpen={callbacks.onOpenSearchResult}
                  onEmit={emit}
                />
              ))}
            </div>
          ) : null}
        </div>
      }
      icon={<Globe2 aria-hidden size={16} />}
      id={item.id}
      expanded={expanded}
      onExpandedChange={onExpandedChange}
      status={item.status}
      title={item.titleOverride ?? t("webSearch.title")}
    />
  );
}

export function ActivityToolDisclosure({
  defaultExpanded = false,
  disabled,
  expanded: controlledExpanded,
  id,
  status,
  icon,
  title,
  detail,
  trailing,
  onExpandedChange,
}: ActivityToolDisclosureProps) {
  const agenticConfig = useConfig();
  const prefixCls = agenticConfig.getPrefixCls("activity");

  const [uncontrolledExpanded, setUncontrolledExpanded] =
    useState(defaultExpanded);
  const expanded = controlledExpanded ?? uncontrolledExpanded;
  const hasDetail = Boolean(detail);
  const disabledDisclosure = disabled || !hasDetail;
  const detailsId = `${id}-details`;

  function setExpanded(nextExpanded: boolean) {
    if (controlledExpanded === undefined) {
      setUncontrolledExpanded(nextExpanded);
    }
    onExpandedChange?.(nextExpanded);
  }

  return (
    <div className={`${prefixCls}-toolBlock`} data-status={status}>
      <div className={`${prefixCls}-toolHeader`}>
        <ActivitySummaryRow
          controlsId={detailsId}
          disabled={disabledDisclosure}
          expanded={expanded}
          expandable={hasDetail}
          icon={icon}
          onExpandedChange={setExpanded}
          status={<ActivityStatusIcon status={status} />}
          title={title}
          trailing={trailing}
          variant="tool"
        />
      </div>
      {hasDetail && expanded && (
        <div className={`${prefixCls}-toolDetailsWrap`} id={detailsId}>
          {detail}
        </div>
      )}
    </div>
  );
}

type ActivitySummaryRowVariant = "command" | "tool";

interface ActivitySummaryRowProps {
  controlsId?: string;
  disabled?: boolean;
  expanded?: boolean;
  expandable: boolean;
  icon?: ReactNode;
  onExpandedChange?: (expanded: boolean) => void;
  status?: ReactNode;
  title: ReactNode;
  trailing?: ReactNode;
  variant: ActivitySummaryRowVariant;
}

function ActivitySummaryRow({
  controlsId,
  disabled = false,
  expanded = false,
  expandable,
  icon,
  onExpandedChange,
  status,
  title,
  trailing,
  variant,
}: ActivitySummaryRowProps) {
  const agenticConfig = useConfig();
  const prefixCls = agenticConfig.getPrefixCls("activity");

  const isToolRow = variant === "tool";

  return (
    <>
      <button
        className={clsx(
          `${prefixCls}-activitySummaryRow`,
          `${prefixCls}-activitySummaryRow--${variant}`,
          isToolRow ? `${prefixCls}-toolRow` : `${prefixCls}-commandRunSummary`,
        )}
        type="button"
        onClick={() => {
          if (expandable) {
            onExpandedChange?.(!expanded);
          }
        }}
        aria-expanded={expandable ? expanded : undefined}
        aria-controls={expandable ? controlsId : undefined}
        disabled={disabled}
      >
        {isToolRow && (
          <span
            className={`${prefixCls}-activitySummaryRow__icon ${prefixCls}-toolRow__icon`}
          >
            {icon}
          </span>
        )}
        <span
          className={clsx(
            `${prefixCls}-activitySummaryRow__title`,
            isToolRow
              ? `${prefixCls}-toolRow__title`
              : `${prefixCls}-commandRunSummary__text`,
          )}
        >
          {title}
        </span>
        {status && (
          <span
            className={`${prefixCls}-activitySummaryRow__status ${prefixCls}-toolRow__status`}
          >
            {status}
          </span>
        )}
        {expandable && (
          <ChevronRight
            aria-hidden
            className={clsx(
              `${prefixCls}-activitySummaryRow__chevron`,
              isToolRow
                ? `${prefixCls}-toolRow__chevron`
                : `${prefixCls}-commandRunSummary__chevron`,
              expanded && `${prefixCls}-activitySummaryRow__chevron--expanded`,
              expanded &&
                (isToolRow
                  ? `${prefixCls}-toolRow__chevron--expanded`
                  : `${prefixCls}-commandRunSummary__chevron--expanded`),
            )}
            size={18}
          />
        )}
      </button>
      {trailing}
    </>
  );
}

interface OperationLine {
  label: ReactNode;
  value: ReactNode;
}

function OperationLineList({ lines }: { lines: OperationLine[] }) {
  const agenticConfig = useConfig();
  const prefixCls = agenticConfig.getPrefixCls("activity");

  return (
    <div className={`${prefixCls}-operationList`}>
      {lines.map((line, index) => (
        <div className={`${prefixCls}-operationLine`} key={index}>
          <span className={`${prefixCls}-operationLine__label`}>
            {line.label}
          </span>
          <span className={`${prefixCls}-operationLine__value`}>
            {line.value}
          </span>
        </div>
      ))}
    </div>
  );
}

export function ActivityFileDiffStats({
  additions,
  deletions,
}: ActivityFileDiffStatsProps) {
  const agenticConfig = useConfig();
  const prefixCls = agenticConfig.getPrefixCls("activity");

  if (additions == null && deletions == null) {
    return null;
  }
  return (
    <span className={`${prefixCls}-fileDiffStats`}>
      <span className={`${prefixCls}-fileDiffStats__add`}>
        +{additions ?? 0}
      </span>
      <span className={`${prefixCls}-fileDiffStats__delete`}>
        -{deletions ?? 0}
      </span>
    </span>
  );
}

const activityTimelineRenderPrimitives: ActivityTimelineRenderPrimitives = {
  ActivityFileDiffStats,
  ActivityInlineCode,
  ActivityShellBlock,
  ActivityStatusIcon,
  ActivityToolDisclosure,
};

function ApprovalBlock({
  callbacks,
  emit,
  item,
}: {
  item: CommandExecutionActivityItem;
  callbacks: ActivityTimelineCallbacks;
  emit?: (event: ActivityItemEvent | string, payload?: unknown) => void;
}) {
  const agenticConfig = useConfig();
  const prefixCls = agenticConfig.getPrefixCls("activity");

  const t = useT("activityTimeline");
  const approval = item.approval;
  if (!approval) {
    return null;
  }
  const showApproveOnce =
    !approval.decisions || approval.decisions.includes("approve");
  const showApproveSession =
    !approval.decisions || approval.decisions.includes("approveForSession");
  const showDeny = !approval.decisions || approval.decisions.includes("deny");

  return (
    <div className={`${prefixCls}-approvalBox`}>
      <div className={`${prefixCls}-approvalBox__copy`}>
        {approval.reason ?? t("approval.defaultReason")}
      </div>
      <div className={`${prefixCls}-approvalBox__actions`}>
        {showApproveOnce && (
          <button
            className={`${prefixCls}-button ${prefixCls}-button--primary`}
            type="button"
            onClick={() => {
              callbacks.onApproveCommand?.(item.id, "once");
              emit?.("command.approve", { scope: "once" });
            }}
          >
            {t("approval.approveOnce")}
          </button>
        )}
        {showApproveSession && (
          <button
            className={`${prefixCls}-button`}
            type="button"
            onClick={() => {
              callbacks.onApproveCommand?.(item.id, "session");
              emit?.("command.approve", { scope: "session" });
            }}
          >
            {t("approval.approveSession")}
          </button>
        )}
        {showDeny && (
          <button
            className={`${prefixCls}-button ${prefixCls}-button--danger`}
            type="button"
            onClick={() => {
              callbacks.onDenyCommand?.(item.id);
              emit?.("command.deny");
            }}
          >
            {t("approval.deny")}
          </button>
        )}
      </div>
    </div>
  );
}

function KeyValue({
  label,
  children,
}: {
  label: ReactNode;
  children: ReactNode;
}) {
  const agenticConfig = useConfig();
  const prefixCls = agenticConfig.getPrefixCls("activity");

  return (
    <div className={`${prefixCls}-keyValue`}>
      <span className={`${prefixCls}-keyValue__label`}>{label}</span>
      <span className={`${prefixCls}-keyValue__value`}>{children}</span>
    </div>
  );
}

function CommandActionPill({ action }: { action: CommandAction }) {
  const agenticConfig = useConfig();
  const prefixCls = agenticConfig.getPrefixCls("activity");

  const t = useT("activityTimeline");
  return (
    <span className={`${prefixCls}-actionPill`}>
      {getActionLabel(action, t)}
    </span>
  );
}

function SearchResultRow({
  itemId,
  onEmit,
  result,
  onOpen,
}: {
  itemId: string;
  result: WebSearchResult;
  onEmit?: (event: ActivityItemEvent | string, payload?: unknown) => void;
  onOpen?: (result: WebSearchResult, itemId: string) => void;
}) {
  const agenticConfig = useConfig();
  const prefixCls = agenticConfig.getPrefixCls("activity");

  return (
    <button
      className={`${prefixCls}-searchResult`}
      type="button"
      onClick={() => {
        onOpen?.(result, itemId);
        onEmit?.("webSearch.result.open", { result });
      }}
    >
      <span className={`${prefixCls}-searchResult__title`}>
        {result.title}
        <ExternalLink aria-hidden size={13} />
      </span>
      <span className={`${prefixCls}-searchResult__url`}>
        {formatUrl(result.url)}
      </span>
      {result.snippet && (
        <span className={`${prefixCls}-searchResult__snippet`}>
          {result.snippet}
        </span>
      )}
    </button>
  );
}

function getProcessDefaultExpanded(
  items: ActivityTimelineItem[],
  defaultCollapseCompleted: boolean,
  defaultExpanded?: boolean,
) {
  if (defaultExpanded !== undefined) {
    return defaultExpanded;
  }
  const status = getProcessStatus(items);
  if (status === "success") {
    return !defaultCollapseCompleted;
  }
  return (
    status === "running" || status === "failed" || status === "pendingApproval"
  );
}

function getProcessStatus(
  items: Array<{ status: ActivityStatus }>,
): ActivityStatus {
  if (items.some((item) => item.status === "failed")) {
    return "failed";
  }
  if (items.some((item) => item.status === "pendingApproval")) {
    return "pendingApproval";
  }
  if (items.some((item) => item.status === "running")) {
    return "running";
  }
  if (items.some((item) => item.status === "queued")) {
    return "queued";
  }
  if (items.length && items.every((item) => item.status === "declined")) {
    return "declined";
  }
  return "success";
}

function getTotalDuration(items: Array<{ durationMs?: number }>) {
  let total = 0;
  let hasDuration = false;
  for (const item of items) {
    if (item.durationMs != null) {
      total += item.durationMs;
      hasDuration = true;
    }
  }
  return hasDuration ? total : undefined;
}

function isReasoningActivityItem(
  item: ActivityTimelineItem | undefined,
): item is ReasoningActivityItem {
  return (
    item?.type === "reasoning" &&
    Array.isArray((item as ReasoningActivityItem).summary)
  );
}

function isCommandExecutionActivityItem(
  item: ActivityTimelineItem | undefined,
): item is CommandExecutionActivityItem {
  const commandItem = item as CommandExecutionActivityItem | undefined;
  return (
    item?.type === "command" &&
    typeof commandItem?.command === "string" &&
    Array.isArray(commandItem.actions)
  );
}

function isFileChangeActivityItem(
  item: ActivityTimelineItem | undefined,
): item is FileChangeActivityItem {
  return (
    item?.type === "fileChange" &&
    Array.isArray((item as FileChangeActivityItem).changes)
  );
}

function isMcpToolCallActivityItem(
  item: ActivityTimelineItem | undefined,
): item is McpToolCallActivityItem {
  const mcpItem = item as McpToolCallActivityItem | undefined;
  return (
    item?.type === "mcpToolCall" &&
    typeof mcpItem?.server === "string" &&
    typeof mcpItem.tool === "string"
  );
}

function isWebSearchActivityItem(
  item: ActivityTimelineItem | undefined,
): item is WebSearchActivityItem {
  return (
    item?.type === "webSearch" &&
    typeof (item as WebSearchActivityItem).query === "string"
  );
}

function isCommandRunGroupEntry(
  entry: ActivityTimelineEntry,
): entry is Extract<ActivityTimelineEntry, { type: "commandRunGroup" }> {
  return (
    entry.type === "commandRunGroup" &&
    "items" in entry &&
    Array.isArray(entry.items)
  );
}

function groupActivityEntries(
  items: ActivityTimelineItem[],
  { groupCommandRuns }: { groupCommandRuns: boolean },
): ActivityTimelineEntry[] {
  const entries: ActivityTimelineEntry[] = [];
  let index = 0;

  while (index < items.length) {
    const item = items[index];
    if (
      !groupCommandRuns ||
      !isCommandExecutionActivityItem(item) ||
      !isCommandRunItem(item)
    ) {
      entries.push(item);
      index += 1;
      continue;
    }

    const group: CommandExecutionActivityItem[] = [item];
    index += 1;
    while (
      index < items.length &&
      isCommandExecutionActivityItem(items[index]) &&
      isCommandRunItem(items[index] as CommandExecutionActivityItem)
    ) {
      group.push(items[index] as CommandExecutionActivityItem);
      index += 1;
    }

    if (group.length === 1) {
      entries.push(group[0]);
    } else {
      entries.push({
        id: `command-run-group-${group.map((command) => command.id).join("-")}`,
        type: "commandRunGroup",
        items: group,
      });
    }
  }

  return entries;
}

function commandIcon(actions: CommandAction[]) {
  const first = actions[0];
  if (first?.type === "read") {
    return <SquareTerminal aria-hidden size={16} />;
  }
  if (first?.type === "listFiles") {
    return <FolderTree aria-hidden size={16} />;
  }
  if (first?.type === "search") {
    return <Search aria-hidden size={16} />;
  }
  return <Code2 aria-hidden size={16} />;
}

function getCommandTitle(item: CommandExecutionActivityItem, t: TFunction) {
  if (isCommandRunItem(item)) {
    if (item.status === "running") {
      return t("commandTitle.runningWithCommand", { command: item.command });
    }
    if (item.status === "failed") {
      return t("commandTitle.commandFailed");
    }
    if (item.status === "pendingApproval") {
      return t("commandTitle.commandPendingApproval");
    }
    return t("commandTitle.commandDone");
  }

  const readCount = item.actions.filter(
    (action) => action.type === "read",
  ).length;
  const searchAction = item.actions.find((action) => action.type === "search");
  const first = item.actions[0];

  if (item.status === "running") {
    if (searchAction?.type === "search") {
      const target =
        searchAction.path ??
        searchAction.query ??
        t("actionLabel.codeFallback");
      return t("commandTitle.runningSearchIn", { target });
    }
    if (readCount > 0) {
      return readCount > 1
        ? t("commandTitle.runningReadMany", { count: readCount })
        : t("commandTitle.runningReadOne");
    }
    if (first?.type === "listFiles") {
      return t("commandTitle.runningListFiles");
    }
    return t("commandTitle.runningExecute");
  }

  if (readCount > 0 && searchAction) {
    return t("commandTitle.readManyAndSearch", { count: readCount });
  }
  if (readCount > 0) {
    return t("commandTitle.readMany", { count: readCount });
  }
  if (searchAction) {
    return t("commandTitle.searchedCode");
  }
  if (!first) {
    return t("commandTitle.executedShort", {
      command: shortCommand(item.command),
    });
  }
  switch (first.type) {
    case "read":
      return t("commandTitle.readFile");
    case "listFiles":
      return t("commandTitle.listedFiles");
    case "search":
      return t("commandTitle.searchedFiles");
    case "run":
    case "unknown":
      return t("commandTitle.executedCommand");
  }
}

function getCommandRunGroupTitle(
  items: CommandExecutionActivityItem[],
  status: ActivityStatus,
  t: TFunction,
) {
  if (status === "running") {
    return t("commandGroup.running", { count: items.length });
  }
  // failed / success collapse to the same "done" copy today — matches
  // pre-migration behavior where both branches returned `已运行 N 条命令`.
  return t("commandGroup.done", { count: items.length });
}

function getCommandRunRowTitle(
  item: CommandExecutionActivityItem,
  expanded: boolean,
  t: TFunction,
) {
  const prefix = getCommandRunPrefix(item.status, t);
  const subject = expanded ? t("commandRow.subjectCommand") : item.command;
  const duration = item.durationMs
    ? t("commandRow.durationSuffix", {
        duration: formatProcessDuration(item.durationMs),
      })
    : "";
  return `${prefix}${subject}${duration}`;
}

function getCommandRunPrefix(status: ActivityStatus, t: TFunction) {
  if (status === "running") {
    return t("commandRunPrefix.running");
  }
  if (status === "failed") {
    return t("commandRunPrefix.failed");
  }
  if (status === "pendingApproval") {
    return t("commandRunPrefix.pendingApproval");
  }
  return t("commandRunPrefix.done");
}

function getCommandShellStatus(status: ActivityStatus, t: TFunction) {
  if (status === "running") {
    return t("commandShellStatus.running");
  }
  if (status === "failed") {
    return t("commandShellStatus.failed");
  }
  if (status === "pendingApproval") {
    return t("commandShellStatus.pendingApproval");
  }
  return t("commandShellStatus.success");
}

function formatCommandShellText({
  command,
  emptyOutput,
  label,
  output,
  status,
  t,
}: {
  command: string;
  emptyOutput: ReactNode;
  label: ReactNode;
  output: string;
  status: ActivityStatus;
  t: TFunction;
}) {
  return [
    String(label),
    `$ ${command}`,
    output || String(emptyOutput),
    getCommandShellStatus(status, t),
  ].join("\n");
}

function getCommandActionLines(
  actions: CommandAction[],
  t: TFunction,
): OperationLine[] {
  return actions.flatMap((action) => {
    switch (action.type) {
      case "read":
        return [
          {
            label: t("operationLine.read"),
            value: action.name ?? basename(action.path),
          },
        ];
      case "listFiles":
        return [
          {
            label: t("operationLine.listed"),
            value: action.path ?? t("actionLabel.filesFallback"),
          },
        ];
      case "search":
        return [
          {
            label: t("operationLine.searchedFor"),
            value:
              action.query ?? action.path ?? t("actionLabel.filesFallback"),
          },
        ];
      case "run":
      case "unknown":
        return [];
    }
  });
}

function isExecutionAction(action: CommandAction) {
  return action.type === "run" || action.type === "unknown";
}

function isCommandRunItem(item: CommandExecutionActivityItem) {
  return item.actions.length === 0 || item.actions.some(isExecutionAction);
}

function getActionLabel(action: CommandAction, t: TFunction) {
  switch (action.type) {
    case "read":
      return t("actionLabel.read", {
        name: action.name ?? basename(action.path),
      });
    case "listFiles":
      return t("actionLabel.list", {
        path: action.path ?? t("actionLabel.filesFallback"),
      });
    case "search":
      return t("actionLabel.search", {
        query: action.query ?? t("actionLabel.filesFallback"),
      });
    case "run":
      return shortCommand(action.command);
    case "unknown":
      return shortCommand(action.command);
  }
}

function FileChangeTitle({
  item,
  t,
}: {
  item: FileChangeActivityItem;
  t: TFunction;
}) {
  const agenticConfig = useConfig();
  const prefixCls = agenticConfig.getPrefixCls("activity");
  const change = item.changes[0];
  if (item.status === "running" && item.changes.length === 1 && change) {
    return (
      <span className={`${prefixCls}-fileChangeTitle`}>
        {getFileChangeDetailLabel(change.kind, item.status, t)}
        <span className={`${prefixCls}-fileTitlePath`}>
          {basename(change.path)}
        </span>
        <ActivityFileDiffStats
          additions={change.additions}
          deletions={change.deletions}
        />
      </span>
    );
  }
  return getFileChangeTitle(item.changes, item.status, t);
}

function getFileChangeTitle(
  changes: FileUpdateActivityChange[],
  status: ActivityStatus,
  t: TFunction,
) {
  if (changes.length === 0) {
    return t("fileChange.title.empty");
  }
  const count = changes.length;
  const kinds = new Set(changes.map((change) => change.kind));
  if (kinds.size > 1) {
    return t(
      status === "running"
        ? "fileChange.title.runningMixed"
        : "fileChange.title.doneMixed",
      { count },
    );
  }
  const kind = changes[0]?.kind;
  if (kind === "add") {
    return t(
      status === "running"
        ? "fileChange.title.runningAdd"
        : "fileChange.title.doneAdd",
      { count },
    );
  }
  if (kind === "delete") {
    return t(
      status === "running"
        ? "fileChange.title.runningDelete"
        : "fileChange.title.doneDelete",
      { count },
    );
  }
  return t(
    status === "running"
      ? "fileChange.title.runningEdit"
      : "fileChange.title.doneEdit",
    { count },
  );
}

function getFileChangeDetailLabel(
  kind: FileUpdateActivityChange["kind"],
  status: ActivityStatus,
  t: TFunction,
) {
  const running = status === "running";
  if (kind === "add") {
    return t(
      running ? "fileChange.detail.runningAdd" : "fileChange.detail.doneAdd",
    );
  }
  if (kind === "delete") {
    return t(
      running
        ? "fileChange.detail.runningDelete"
        : "fileChange.detail.doneDelete",
    );
  }
  return t(
    running ? "fileChange.detail.runningEdit" : "fileChange.detail.doneEdit",
  );
}

function splitOutput(output: string | undefined, maxLines: number) {
  if (!output) {
    return { preview: "", omittedLineCount: 0 };
  }
  const lines = output.split(/\r?\n/);
  if (lines.length <= maxLines) {
    return { preview: output, omittedLineCount: 0 };
  }
  return {
    preview: lines.slice(0, maxLines).join("\n"),
    omittedLineCount: lines.length - maxLines,
  };
}

function renderInlineCode(text: string) {
  const parts = text.split(/(`[^`]+`)/g);
  return parts.map((part, index) => {
    if (part.startsWith("`") && part.endsWith("`")) {
      return (
        <ActivityInlineCode key={`${part}-${index}`}>
          {part.slice(1, -1)}
        </ActivityInlineCode>
      );
    }
    return <span key={`${part}-${index}`}>{part}</span>;
  });
}

export function ActivityInlineCode({
  children,
  className,
}: ActivityInlineCodeProps) {
  const agenticConfig = useConfig();
  const prefixCls = agenticConfig.getPrefixCls("activity");

  return (
    <code className={clsx(`${prefixCls}-reasoningCode`, className)}>
      {children}
    </code>
  );
}

function stringifyUnknown(value: unknown) {
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

function shortCommand(command: string) {
  const normalized = command.replace(/\s+/g, " ").trim();
  if (normalized.length <= 56) {
    return normalized || "command";
  }
  return `${normalized.slice(0, 53)}...`;
}

function basename(path: string) {
  const cleanPath = path.replace(/\/+$/, "");
  return cleanPath.split("/").pop() || cleanPath || path;
}

function formatProcessDuration(durationMs: number) {
  const totalSeconds = Math.max(0, Math.round(durationMs / 1000));
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  if (minutes > 0) {
    return `${minutes}m ${seconds}s`;
  }
  if (seconds > 0) {
    return `${seconds}s`;
  }
  return `${durationMs}ms`;
}

function formatUrl(url: string) {
  try {
    const parsed = new URL(url);
    return parsed.hostname;
  } catch {
    return url;
  }
}
