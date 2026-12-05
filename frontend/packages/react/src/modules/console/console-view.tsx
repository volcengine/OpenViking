import { useConsoleCommandRecords } from './use-console-command-records.js';
import { clearCommand, commandHandlers } from './clear-command.js';
import { useConsoleActivation } from './use-console-activation.js';
import { useConversationMode } from './use-conversation-mode.js';
import { useConsoleHostTasks } from './use-console-host-tasks.js';
import { consoleLabels, useRenderErrors } from './labels.js';
import { ErrorBoundary } from '../../shared/error-boundary/error-boundary.js';
import { ConsoleTaskNotifications } from './task-notifications.js';
import { TaskNoticeCenterPresence } from './task-notice-center.js';
import { LocaleProvider, useLocale } from '../../shared/locale-context.js';
import { useContext, useId, useRef } from 'react';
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
    requestOptions: _requestOptions,
    onModeChange: _onModeChange,
    onOpenUri,
    conversation: _conversation,
    command,
    chatOptions,
    taskService: _taskService,
    commandOptions,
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
  const renderErrors = useRenderErrors();
  const { activation, chatReady, visibleModes } = useConsoleActivation(
    props,
    modes,
  );
  const showConversation = visibleModes.includes('conversation');
  const draftIdentity = useConversationDraftIdentity(props);
  const state = useConsole(
    { ...props, modes: visibleModes, locale },
    draftIdentity,
  );
  const commandRecords = useConsoleCommandRecords(state.records, locale);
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
  useConversationMode(state.mode, leaveConversation);
  const botLocale = conversationProps.locale ?? locale;
  const botLabels = {
    ...consoleLabels(botLocale, overrides).vikingBot,
    ...conversationProps.labels,
  };
  useConsoleHostTasks(trackedTasks);
  const hasNoticeCenter = useContext(TaskNoticeCenterPresence);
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
        {!hasNoticeCenter && (
          <ConsoleTaskNotifications
            hideCommandTaskNotifications={hideCommandTaskNotifications}
            locale={locale}
            onOpenMemoryUri={conversationProps.onOpenUri ?? onOpenUri}
            notices={taskNotices}
            onTaskTrackingChange={onTaskTrackingChange}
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
              onClear={() => clearCommand(state.clear, fillCommand)}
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
            activationActions={slots?.activationActions}
            isActivationStartDisabled={chatOptions?.isActivationStartDisabled}
            onBeforeActivationStart={chatOptions?.onBeforeActivationStart}
            activationTitle={overrides?.activationTitle}
            activationDescription={overrides?.activationDescription}
            conversation={conversationProps}
            draft={state.conversationDraft}
            onDraftChange={state.setConversationDraft}
            footer={slots?.conversationContext}
            {...{ onOpenUri, locale: botLocale, labels: botLabels }}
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
              {...{
                monitoringRegion: 'commands',
                message: renderErrors.command,
                resetKeys: [scopeKey],
              }}
            >
              {slots?.commandHelp}
              <CommandConsole
                inputRef={commandInput}
                records={commandRecords}
                history={state.history}
                value={state.command}
                commands={state.commands}
                commandGroups={consoleCommandGroups(locale, commandOptions)}
                {...{
                  locale,
                  busy: state.isExecuting,
                  onValueChange: state.setCommand,
                }}
                quickCommands={quickCommands ?? consoleQuickCommands(locale)}
                {...commandHandlers(state.execute, openCommandUri)}
                labels={labels.commandConsole}
              />
            </ErrorBoundary>
          </div>
        ) : null}
      </div>
    </LocaleProvider>
  );
}
