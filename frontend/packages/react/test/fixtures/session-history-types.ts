import type { UseInfiniteQueryResult } from '@tanstack/react-query';
import type { VikingBotSessions } from '@openviking/react/components/viking-bot';

declare const fetchNextPage: UseInfiniteQueryResult['fetchNextPage'];

export const history: VikingBotSessions = {
  items: [],
  onNew() {},
  onActiveChange() {},
  onLoadMore: () => fetchNextPage(),
};

export const cancellableHistory: VikingBotSessions = {
  ...history,
  onLoadMore: (signal) => signal.throwIfAborted(),
};

import type { ConsoleChatOptions } from '@openviking/react/modules/console';
import type { VikingBotProps, ContextPickerProps } from '@openviking/react';

export const minimal: ConsoleChatOptions = {
  service: {
    async createSession() {
      return { id: 'test', title: 'test' };
    },
    async *stream({ text }) {
      yield { type: 'complete', text };
    },
  },
};
export const localBot: VikingBotProps = {
  messages: [],
  onSend: async () => {},
};
export const localPicker: ContextPickerProps = {
  open: true,
  rows: [],
  onConfirm() {},
  onCancel() {},
};

import type { ConsoleProps, CommandConsoleProps } from '@openviking/react';
import type { VikingBotComposerProps } from '@openviking/react/components/viking-bot';
export const newOnly: VikingBotSessions = { onNew() {} };
// @ts-expect-error selecting a history entry requires a receiver
export const orphan: VikingBotSessions = { items: [], onNew() {} };
import type { ScopeCascadeStep } from '@openviking/react/modules/scope-cascade';
export const fixed: ScopeCascadeStep = { trigger: { label: 'Fixed' } };
// @ts-expect-error selectable scopes require a receiver
export const missingReceiver: ScopeCascadeStep = {
  options: [],
  selectedKey: '',
};
export const command: CommandConsoleProps = {
  records: [],
  onSubmit: async () => {},
};
export const composer: VikingBotComposerProps = { onSend: async () => {} };
export const managed: ConsoleProps = {
  chatOptions: minimal,
  conversation: { onCopy() {} },
};
// @ts-expect-error a controlled array must not silently disable the configured service
export const ambiguous: ConsoleProps = {
  chatOptions: minimal,
  conversation: { messages: [] },
};
// @ts-expect-error the service owns sending
export const mixed: ConsoleProps = {
  chatOptions: minimal,
  conversation: { onSend() {} },
};
