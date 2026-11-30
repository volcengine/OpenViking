import { useMonitoringBinding } from '../../shared/monitoring/context.js';
import { useTaskTrackerContext } from '../../shared/task-tracking/context.js';
import { readData, tagData } from '../../shared/monitoring/data.js';
import { consoleLabels, useRenderErrors } from './labels.js';
import { ErrorBoundary } from '../../shared/error-boundary/error-boundary.js';
import { ConsoleTaskNotifications } from './task-notifications.js';
import { TaskNoticeCenterPresence } from './task-notice-center.js';
import { formatConsoleTaskResult } from './task-records.js';
import { LocaleProvider, useLocale } from '../../shared/locale-context.js';
import { useOvSignal } from '../../client/provider.js';
import { useContext, useEffect, useId, useMemo, useRef } from 'react';
import { CommandConsole } from '../../components/command-console/index.js';
import { VikingBotSessionActions } from '../../components/viking-bot/index.js';
import { useConsole } from './use-console.js';
import { useConversation } from './use-conversation.js';
import {
  consoleCommandGroups,
  consoleQuickCommands,
} from './command-catalog.js';
import { ConsoleToolbar } from './console-toolbar.js';
import { ConsoleConversationPanel } from './console-conversation-panel.js';
import { useBotActivation } from './use-bot-activation.js';
import { useConversationDraftIdentity } from './use-conversation-draft-identity.js';
import type { ConsoleMode, ConsoleProps } from './types.js';

const defaultModes: readonly ConsoleMode[] = ['conversation', 'command'];

export function ConsoleView(props: ConsoleProps) {
  const {
    mode: _mode,
    modes = defaultModes,
    defaultMode: _defaultMode,
    locale: localeProp,
    hideCommandTaskNotifications,
    quickCommands,
    scopeKey,
    commandHistoryKey: _commandHistoryKey,
    requestOptions,
    onModeChange: _onModeChange,
    onOpenUri,
    conversation: _conversation,
    command,
    chatOptions,
    taskService: _taskService,
    commandOptions: _commandOptions,
    taskNotices,
    trackedTasks,
    onTaskTrackingChange,
    slots,
    labels: overrides,
    className,
    ...rest
  } = props;
  const locale = useLocale(localeProp);
  const openCommandUri = command?.onOpenUri ?? onOpenUri;
  const renderErrors = useRenderErrors(locale);
  const inheritedSignal = useOvSignal();
  const activation = useBotActivation({
    activation: chatOptions?.activation,
    enabled: modes.includes('conversation'),
    scopeKey: chatOptions?.scopeKey ?? scopeKey,
    signal:
      (chatOptions?.requestOptions ?? requestOptions)?.signal ??
      inheritedSignal,
  });
  const { status } = activation.state;
  const chatReady = status === 'ready';
  const visibleModes =
    status === 'disabled'
      ? modes.filter((item) => item !== 'conversation')
      : modes;
  const showConversation = visibleModes.includes('conversation');
  const draftIdentity = useConversationDraftIdentity(props);
  const state = useConsole(
    { ...props, modes: visibleModes, locale },
    draftIdentity,
  );
  const commandRecords = useMemo(
    () =>
      state.records.map((record) => formatConsoleTaskResult(record, locale)),
    [state.records, locale],
  );
  const monitoring = useMonitoringBinding();
  tagData(monitoring, commandRecords, readData(monitoring, [state.records]));
  const labels = consoleLabels(locale, overrides);
  const managedConversation = useConversation(
    { ...props, locale, modes: chatReady ? modes : [] },
    state.setConversationDraft,
    state.conversationDraft,
  );
  const {
    sessions,
    headerActions,
    feedback,
    leaveConversation,
    ...conversationProps
  } = managedConversation;
  const previousMode = useRef(state.mode);
  // Synchronize the committed mode with the conversation's network lifecycle.
  // A controlled toolbar click cannot determine whether the host accepted the
  // transition. Recording each actual mode prevents repeat cleanup on rerender.
  useEffect(() => {
    const previous = previousMode.current;
    previousMode.current = state.mode;
    if (previous === 'conversation' && state.mode === 'command') {
      leaveConversation?.();
    }
  }, [state.mode, leaveConversation]);
  const botLocale = conversationProps.locale ?? locale;
  const botLabels = {
    ...consoleLabels(botLocale, overrides).vikingBot,
    ...conversationProps.labels,
  };
  // Effect necessity: the host's task list is external data the scheduler must poll;
  // rendering must not start requests, and a changed list has to register new ids and
  // release removed ones. Cleanup releases the source when the host stops providing tasks.
  // 必要性：宿主的任务列表是调度器要轮询的外部数据；渲染不能发起请求，列表变化时要
  // 登记新任务并释放已移除的。宿主停止提供任务时由清理释放来源。
  const tracking = useTaskTrackerContext();
  const hasNoticeCenter = useContext(TaskNoticeCenterPresence);
  const trackedKey = JSON.stringify(trackedTasks ?? []);
  const tracked = useRef(new Map<string, string>());
  // 来源的持有与任务列表的增删分开：列表变化时只同步登记，不再释放来源。之前把 release
  // 放在同一个 effect 的清理里，列表一变就先删掉来源下的全部任务，而下面的「沿用原 key」
  // 又会跳过重新登记，导致仍在列表里的任务通知和轮询一起消失。
  // Holding the source is separated from syncing the list: a list change only syncs the
  // registrations and no longer releases the source. With release in the same effect's cleanup,
  // every list change first dropped all tasks under that source, while the "keep the existing
  // key" branch below skipped re-registering them, so notices and polling vanished for tasks
  // still in the list.
  // Effect necessity: 来源的生命周期跟随 tracker 与 service，只在这两者变化或卸载时释放。
  // Effect necessity: the source lives as long as the tracker and service, and is released only
  // when those change or on unmount.
  useEffect(() => {
    if (!tracking) return;
    const source = tracking.tracker.source(
      ['console-host-tasks', tracking.service],
      tracking.service ?? {
        getTask: async () => ({ id: '', status: undefined }),
      },
    );
    const release = tracking.tracker.retain(source);
    return () => {
      tracked.current.clear();
      release();
    };
  }, [tracking]);
  // Effect necessity: 宿主传入的任务列表是外部数据，列表变化时要把新 id 登记进调度器并
  // 释放已移除的；渲染不能发起登记，只能由 effect 随列表同步。
  // Effect necessity: the host's task list is external data; a changed list must register new
  // ids and release removed ones, and only an effect can sync that after render.
  useEffect(() => {
    if (!tracking || !trackedTasks?.length) {
      // 列表变空时同步清空，否则同 id 再出现会命中过期 key 而跳过登记。
      // Clear when the list empties, otherwise the same id returning would hit a stale key and
      // skip registration.
      tracked.current.clear();
      return;
    }
    const source = tracking.tracker.source(
      ['console-host-tasks', tracking.service],
      tracking.service ?? {
        getTask: async () => ({ id: '', status: undefined }),
      },
    );
    const next = new Map<string, string>();
    for (const task of trackedTasks) {
      // 已登记的任务沿用原 key，避免整条通知重建。Keep the existing key so a still-listed task keeps its notice.
      // 登记为可轮询的来源：trackedTasks 的语义是「由通知调度持续轮询到终态」，
      // 而 host origin 被 canPoll 排除，登记成 host 会让这些任务永远停在初始快照。
      // Registered as a pollable origin: trackedTasks means "poll through to a terminal state",
      // and host origin is excluded by canPoll, so registering as host would freeze these tasks
      // at their initial snapshot.
      const key =
        tracked.current.get(task.id) ?? tracking.tracker.track(task, source);
      next.set(task.id, key);
    }
    tracked.current.forEach((key, id) => {
      if (!next.has(id)) tracking.tracker.untrack(key);
    });
    tracked.current = next;
  }, [tracking, trackedKey]);
  const id = useId();
  const commandPanel = useRef<HTMLDivElement>(null);
  const commandInput = useRef<HTMLTextAreaElement>(null);
  const fillCommand = (command: string) => {
    state.setCommand(command);
    commandInput.current?.focus({ preventScroll: true });
  };
  return (
    <LocaleProvider locale={locale}>
      <div
        {...rest}
        className={['ov-console', className].filter(Boolean).join(' ')}
      >
        {feedback}
        {hasNoticeCenter ? null : (
          <ConsoleTaskNotifications
            hideCommandTaskNotifications={hideCommandTaskNotifications}
            locale={locale}
            onOpenMemoryUri={conversationProps.onOpenUri ?? onOpenUri}
            {...(taskNotices ? { notices: taskNotices } : {})}
            {...(onTaskTrackingChange ? { onTaskTrackingChange } : {})}
          />
        )}
        {state.mode ? (
          <ErrorBoundary message={renderErrors.toolbar} resetKeys={[scopeKey]}>
            <ConsoleToolbar
              mode={state.mode}
              modes={visibleModes}
              panelId={id}
              commandPanelRef={commandPanel}
              commandInputRef={commandInput}
              locale={locale}
              labels={labels}
              history={state.history}
              isExecuting={state.isExecuting}
              onModeChange={state.setMode}
              onClear={() => {
                state.clear();
                fillCommand('');
              }}
              onRecall={fillCommand}
              conversationActions={
                chatReady ? (
                  <VikingBotSessionActions
                    sessions={sessions}
                    extra={headerActions}
                    onOpenUri={conversationProps.onOpenUri ?? onOpenUri}
                    onCopy={conversationProps.onCopy}
                    labels={botLabels}
                    locale={botLocale}
                  />
                ) : undefined
              }
            >
              {slots?.toolbar}
            </ConsoleToolbar>
          </ErrorBoundary>
        ) : null}
        {showConversation ? (
          <ConsoleConversationPanel
            id={`${id}-conversation`}
            commandPanelRef={commandPanel}
            commandInputRef={commandInput}
            active={state.mode === 'conversation' || state.mode === undefined}
            activation={activation}
            media={chatOptions?.activation?.media}
            activationIntro={slots?.activationIntro}
            activationTitle={overrides?.activationTitle}
            activationDescription={overrides?.activationDescription}
            conversation={conversationProps}
            draft={state.conversationDraft}
            onDraftChange={state.setConversationDraft}
            footer={slots?.conversationContext}
            onOpenUri={onOpenUri}
            locale={botLocale}
            labels={botLabels}
          />
        ) : null}
        {visibleModes.includes('command') ? (
          <div
            id={`${id}-command`}
            ref={commandPanel}
            className="ov-console__panel"
            tabIndex={-1}
            hidden={state.mode !== 'command'}
          >
            <ErrorBoundary
              monitoringRegion="commands"
              message={renderErrors.command}
              resetKeys={[scopeKey]}
            >
              {slots?.commandHelp}
              <CommandConsole
                inputRef={commandInput}
                records={commandRecords}
                history={state.history}
                value={state.command}
                commands={state.commands}
                commandGroups={consoleCommandGroups(locale)}
                locale={locale}
                busy={state.isExecuting}
                quickCommands={quickCommands ?? consoleQuickCommands(locale)}
                onValueChange={state.setCommand}
                onSubmit={(next) => void state.execute(next)}
                onOpenUri={openCommandUri}
                labels={labels.commandConsole}
              />
            </ErrorBoundary>
          </div>
        ) : null}
      </div>
    </LocaleProvider>
  );
}
