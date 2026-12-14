import { clearCommand } from './clear-command.js';
import { useConsoleActivation } from './use-console-activation.js';
import { useConversationMode } from './use-conversation-mode.js';
import { useConsoleHostTasks } from './use-console-host-tasks.js';
import { consoleLabels, useRenderErrors } from './labels.js';
import { ErrorBoundary } from '../../shared/error-boundary/error-boundary.js';
import { ConsoleTaskNotifications } from './task-notifications.js';
import { TaskNoticeCenterPresence } from './task-notice-center.js';
import { LocaleProvider, useLocale } from '../../shared/locale-context.js';
import { useContext, useId, useRef } from 'react';
import { VikingBotSessionActions } from '../../components/viking-bot/index.js';
import { useConsole } from './use-console.js';
import { useConversation } from './use-conversation.js';
import { ConsoleToolbar } from './console-toolbar.js';
import { ConsoleCommandPanel } from './console-command-panel.js';
import { ConsoleConversationPanel } from './console-conversation-panel.js';
import { useConsoleCommandInput } from './use-console-focus-recovery.js';
import { useConversationDraftIdentity } from './use-conversation-draft-identity.js';
import type { ConsoleMode, ConsoleProps } from './types.js';

const defaultModes: readonly ConsoleMode[] = ['conversation', 'command'];

export function ConsoleView(props: ConsoleProps) {
  const {
    mode: _mode,
    modes = defaultModes,
    defaultMode: _defaultMode,
    locale: localeProp,
    commandTaskNotificationsDisabled,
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
  const labels = consoleLabels(locale, overrides);
  const managedConversation = useConversation(
    { ...props, locale, modes: chatReady ? modes : [] },
    state.setConversationDraft,
    state.conversationDraft,
  );
  const { sessions, feedback, leaveConversation, ...conversationProps } =
    managedConversation;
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
  const [commandInput, attachCommandInput] =
    useConsoleCommandInput(commandPanel);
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
            commandTaskNotificationsDisabled={commandTaskNotificationsDisabled}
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
                    extra={managedConversation.slots?.headerActions}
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
            activationStartDisabled={chatOptions?.activationStartDisabled}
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
        <ConsoleCommandPanel
          id={`${id}-command`}
          panelRef={commandPanel}
          inputRef={attachCommandInput}
          visible={visibleModes.includes('command')}
          state={state}
          locale={locale}
          labels={labels}
          scopeKey={scopeKey}
          quickCommands={quickCommands}
          commandOptions={commandOptions}
          onOpenUri={command?.onOpenUri ?? onOpenUri}
          help={slots?.commandHelp}
          errorMessage={renderErrors.command}
        />
      </div>
    </LocaleProvider>
  );
}
