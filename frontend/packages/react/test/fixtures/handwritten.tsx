import {
  CommandConsole,
  ExperienceDashboard,
  Console,
  ContextPicker,
  FileBrowser,
  FileTree,
  ScopeSelector,
  ScopeSwitcher,
  VikingBot,
} from '@openviking/react';
import { toFileTreeRows } from '@openviking/react/components/file-tree';
import type { ConsoleChatService } from '@openviking/react/modules/console';
import {
  VikingBotComposer,
  type VikingBotSessionActionsProps,
} from '@openviking/react/components/viking-bot';
import {
  StackedNotification,
  type StackedNotificationProps,
} from '@openviking/react/modules/console/stacked-notification';

const service: ConsoleChatService = {
  async createSession(signal) {
    signal.throwIfAborted();
    return { id: 'session', title: 'Demo' };
  },
  async *stream({ text }, signal) {
    signal.throwIfAborted();
    yield { type: 'complete', text };
  },
};
const rows = toFileTreeRows([{ uri: 'viking://resources/a' }]);
const sessions: VikingBotSessionActionsProps = { sessions: { onNew() {} } };
const notices: StackedNotificationProps = { notices: [], onRemove() {} };

export const examples = (
  <>
    <Console
      chatOptions={{ service }}
      conversation={{ slots: {}, onCopy() {} }}
    />
    <Console conversation={{ messages: [], onSend: ({ text }) => void text }} />
    <VikingBot messages={[]} {...sessions} onSend={({ text }) => void text} />
    <VikingBot messages={[]} slots={{ messageList: <div>Custom view</div> }} />
    <VikingBotComposer value="Read only" />
    <CommandConsole records={[]} onSubmit={(text) => void text} />
    <FileBrowser
      aria-label="Files"
      data-background-refreshing
      ref={{ current: null }}
      onKeyDownCapture={(event) => void event.key}
    />
    <FileTree rows={rows} />
    <ContextPicker
      open
      rows={rows}
      onConfirm={(entries) => void entries[0]?.uri}
      onCancel={() => {}}
    />
    <ScopeSwitcher>
      <ScopeSelector trigger={{ label: 'Fixed' }} />
    </ScopeSwitcher>
    <StackedNotification {...notices} />
  </>
);

// @ts-expect-error Use command callbacks on CommandConsole, not the Console root.
<Console onSubmit={() => {}} />;
// @ts-expect-error Text edits use onDraftChange.
<VikingBot messages={[]} onChange={() => {}} />;
// @ts-expect-error A host must not replace FileBrowser's internal tree with HTML.
<FileBrowser dangerouslySetInnerHTML={{ __html: 'x' }} />;
// @ts-expect-error CommandConsole does not render children.
<CommandConsole records={[]}>Ignored</CommandConsole>;
// @ts-expect-error A service owns both messages and sending.
<Console chatOptions={{ service }} conversation={{ messages: [] }} />;

// @ts-expect-error A managed service owns the streaming state and cancellation.
<Console
  chatOptions={{ service }}
  conversation={{ sending: true, onCancel() {} }}
/>;
<Console conversation={{ messages: [], sending: true, onCancel() {} }} />;

<ExperienceDashboard
  kind="directory"
  uri="viking://resources"
  // @ts-expect-error Page offsets are derived, not independently configurable.
  startIndex={20}
/>;
// @ts-expect-error Conversation regions are customized through slots.
<VikingBot messages={[]}>Ignored conversation</VikingBot>;
<ScopeSelector
  options={[]}
  selectedKey=""
  onSelectionChange={() => {}}
  // @ts-expect-error Custom list scrolling belongs to ScopeOptionList.
  onListScroll={() => {}}
/>;
// @ts-expect-error Expiration actions belong to the host's rowTrailing slot.
<FileTree rows={rows} onOpenRetentionSettings={() => {}} />;
// @ts-expect-error Loading, query and selection drive the opening reveal.
<ContextPicker rows={rows} open autoRevealDisabled />;
