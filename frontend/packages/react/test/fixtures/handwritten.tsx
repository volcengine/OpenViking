import type { OpenVikingProviderProps } from '@openviking/react/client';
import {
  readVikingBotAnthropicMessagesEvents,
  readVikingBotOpenAIChatCompletionsEvents,
  readVikingBotOpenAIResponsesEvents,
  type ConsoleChatService,
  type TaskNoticeCenterProps,
  type VikingBotProtocolAdapterOptions,
  type VikingBotProtocolStreamInput,
} from '@openviking/react/modules/console';
import {
  CommandConsole,
  Console,
  FileBrowser,
  FileTree,
  VikingBot,
} from '@openviking/react';
import { ScopeCascade } from '@openviking/react/modules/scope-cascade';
import { toFileTreeRows } from '@openviking/react/components/file-tree';
import {
  VikingBotComposer,
  type VikingBotSessions,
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
const sessions: VikingBotSessions = { onNew() {} };
const notices: StackedNotificationProps = { notices: [], onRemove() {} };

export const examples = (
  <>
    <Console
      chatOptions={{ service }}
      conversation={{ slots: {}, onCopy() {} }}
    />
    <Console conversation={{ messages: [], onSend: ({ text }) => void text }} />
    <VikingBot
      messages={[]}
      sessions={sessions}
      onSend={({ text }) => void text}
    />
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
    <ScopeCascade levels={[{ trigger: { label: 'Fixed' } }]} />
    <StackedNotification {...notices} />
  </>
);

// @ts-expect-error Use command callbacks on CommandConsole, not the Console root.
<Console onSubmit={() => {}} />;
// @ts-expect-error The controlled input belongs to VikingBotComposer.
<VikingBot messages={[]} onChange={() => {}} />;
// @ts-expect-error A host must not replace FileBrowser's internal tree with HTML.
<FileBrowser dangerouslySetInnerHTML={{ __html: 'x' }} />;
// @ts-expect-error CommandConsole does not render children.
<CommandConsole records={[]}>Ignored</CommandConsole>;
// @ts-expect-error A service owns both messages and sending.
<Console chatOptions={{ service }} conversation={{ messages: [] }} />;

const activeReply = { streaming: { parts: [], iteration: 0 }, onCancel() {} };
// @ts-expect-error A service supplies the stream and determines whether stopping is supported.
<Console chatOptions={{ service }} conversation={activeReply} />;
<Console
  conversation={{
    messages: [],
    streaming: { parts: [], iteration: 0 },
    onCancel() {},
  }}
/>;

// @ts-expect-error Conversation regions are customized through slots.
<VikingBot messages={[]}>Ignored conversation</VikingBot>;
// @ts-expect-error Expiration actions belong to the host's rowTrailing slot.
<FileTree rows={rows} onOpenRetentionSettings={() => {}} />;

// @ts-expect-error The application owns locale through @openviking/react/i18n.
<FileBrowser locale="en-US" />;
// @ts-expect-error A managed chat cannot override application language.
<Console chatOptions={{ service, locale: 'zh-CN' }} />;
// @ts-expect-error Conversation settings also use application language.
<Console conversation={{ messages: [], locale: 'zh-CN' }} />;

// @ts-expect-error Provider scopes requests, never language.
const regionalProvider: OpenVikingProviderProps = { locale: 'en-US' };
// @ts-expect-error The center inherits the application language.
const regionalNotices: TaskNoticeCenterProps = { locale: 'zh-CN' };
void [regionalProvider, regionalNotices];

<Console onOpenUri={(uri) => void uri} />;
// @ts-expect-error Both modes share Console.onOpenUri.
<Console command={{ onOpenUri() {} }} />;
// @ts-expect-error Host-managed messages cannot override Console navigation.
<Console conversation={{ messages: [], onOpenUri() {} }} />;
// @ts-expect-error Service-managed views use the same navigation.
<Console chatOptions={{ service }} conversation={{ onOpenUri() {} }} />;

// @ts-expect-error FileBrowser uses application translations.
<FileBrowser labels={{}} />;
type ExperienceRow =
  import('@openviking/react/modules/file-browser').ExperienceItem;
const unusedMetric: ExperienceRow = {
  uri: 'guide',
  name: 'guide',
  // @ts-expect-error The directory does not display trajectory counts.
  trajectoryCount: 1,
};
void unusedMetric;

const choice = { options: [], selectedKey: '', onSelectionChange() {} };
<ScopeCascade levels={[choice]} />;
// @ts-expect-error Scrolling belongs to an embedded level.
<ScopeCascade levels={[{ ...choice, onScroll() {} }]} />;
<ScopeCascade levels={[{ trigger: { label: 'A' } }, choice]} />;
<ScopeCascade levels={[choice, choice, choice]} />;
// @ts-expect-error Search derives results from the full list.
<ScopeCascade levels={[{ ...choice, visibleOptions: [] }]} />;
// @ts-expect-error A host list is a single level.
<ScopeCascade levels={[{ ...choice, inline: true }, choice]} />;
// @ts-expect-error At least one visible level is required.
<ScopeCascade levels={[]} />;
const noOptions = async () => [];
const mixed = {
  levels: [choice] as const,
  loaders: {
    loadLibraries: noOptions,
    loadSpaces: noOptions,
    loadUsers: noOptions,
  },
};
// @ts-expect-error Loader ownership and host ownership are exclusive, including spread props.
<ScopeCascade {...mixed} />;
<ScopeCascade
  loaders={{
    loadLibraries: noOptions,
    loadSpaces: noOptions,
    loadUsers: noOptions,
  }}
/>;
<ScopeCascade
  loaders={{
    loadLibraries: noOptions,
    loadSpaces: noOptions,
    loadUsers: noOptions,
  }}
  // @ts-expect-error ScopeCascade uses application translations rather than component-level labels.
  labels={{ retry: 'Retry' }}
/>;
// @ts-expect-error The host composes its toolbar beside FileTree.
<FileTree rows={rows} onSearch={() => {}} />;

// @ts-expect-error A controlled panel needs a writer for selection, blur and Escape.
<ScopeCascade levels={[{ ...choice, open: false }]} />;

// @ts-expect-error Host-controlled text requires a writer to send.
<VikingBotComposer value="fixed" onSend={() => {}} />;
// @ts-expect-error Local drafts cannot be controlled by a callback alone.
<VikingBotComposer onChange={() => {}} />;
// @ts-expect-error A host-supplied draft must include a writer.
<Console conversation={{ messages: [], draft: 'fixed' }} />;
// @ts-expect-error The message list is internal.
import { VikingBotMessageList } from '@openviking/react/components/viking-bot';

import type { VikingBotComposerSlots } from '@openviking/react/components/viking-bot';
import {
  VikingBotInteraction,
  type VikingBotInteractionRequest,
} from '@openviking/react/components/viking-bot/interaction';
const editorSlots: VikingBotComposerSlots = { actions: <span /> };
const question: VikingBotInteractionRequest = {
  kind: 'text',
  step: { index: 1, total: 2 },
};
<VikingBotComposer slots={editorSlots} onSend={() => {}} />;
<VikingBotInteraction request={question} requestKey="q2" onSubmit={() => {}} />;
// @ts-expect-error An automatic sequence cannot also declare host-managed progress.
const twoOwners: VikingBotInteractionRequest = {
  kind: 'steps',
  steps: [{ kind: 'text' }],
  step: { index: 0, total: 2 },
};
void twoOwners;
// @ts-expect-error Control the editor through the composer, not the transcript.
<VikingBot messages={[]} draft="unowned" />;

const retiredUpload = { labels: {}, attachments: [] };
// @ts-expect-error Legacy upload properties cannot shadow the managed service.
<Console chatOptions={{ service }} conversation={retiredUpload} />;

// @ts-expect-error ExperienceDashboard is built into FileBrowser, not exported from the package root.
import { ExperienceDashboard } from '@openviking/react';
// @ts-expect-error Console inherits request configuration from OpenVikingProvider.
<Console requestOptions={{}} />;
<Console
  // @ts-expect-error Console groups task options under tasks.
  taskService={{ getTask: async () => ({ id: '1', status: 'running' }) }}
/>;
// @ts-expect-error Console groups command history under commandOptions.historyKey.
<Console commandHistoryKey="k" />;
// @ts-expect-error FileBrowser groups editing lifecycle options under editing.
<FileBrowser confirmResourceLeave={() => true} />;
// @ts-expect-error FileBrowser customizes preview actions through previewActions.items.
<FileBrowser slots={{ extraActions: <span /> }} />;
// @ts-expect-error FileBrowser removed slots.actions in favor of previewActions.items.
<FileBrowser slots={{ actions: null }} />;
// @ts-expect-error ConsoleSkeleton is internal.
import { ConsoleSkeleton } from '@openviking/react/modules/console';

// @ts-expect-error The picker is private to the directory and compile workflows.
import { ContextPicker } from '@openviking/react';
// @ts-expect-error A controlled mode requires a writer.
<Console mode="command" />;
// @ts-expect-error A default is not meaningful in controlled mode.
<Console mode="command" defaultMode="conversation" onModeChange={() => {}} />;
<Console defaultMode="command" />;
<Console mode="conversation" onModeChange={() => {}} />;
<Console modes={['command']} />;

const protocolInput: VikingBotProtocolStreamInput = new Response();
const protocolOptions: VikingBotProtocolAdapterOptions = {
  signal: new AbortController().signal,
};
const protocolStream: ConsoleChatService['stream'] = (_input, signal) =>
  readVikingBotOpenAIResponsesEvents(protocolInput, { signal });
void [
  protocolStream,
  readVikingBotAnthropicMessagesEvents(
    new ReadableStream<Uint8Array>(),
    protocolOptions,
  ),
  readVikingBotOpenAIChatCompletionsEvents(
    (async function* () {
      yield { data: '[DONE]' };
    })(),
  ),
];
// @ts-expect-error Protocol adapters require a Response, ReadableStream, or AsyncIterable<OvStreamEvent>.
readVikingBotOpenAIResponsesEvents('invalid-stream');
