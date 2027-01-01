import { createElement as h, useEffect } from 'react';
import { Console } from '@openviking/react/modules/console';

export function queryConversation({ useVikingBotChat, buildVikingBotMessage }) {
  const query = '我要整理一份周报/日报，并设置定时更新';
  const references = [
    {
      type: 'directory',
      uri: 'viking://user/default/sessions',
      name: 'sessions',
    },
  ];
  const raw = buildVikingBotMessage(query, references);
  const initial = {
    id: 'history',
    role: 'user',
    createdAt: '2026-12-07T08:00:00Z',
    parts: [{ type: 'text', text: raw, format: 'markdown' }],
  };
  const initialMessages = [initial];
  const saved = [];
  const requests = [];
  const copied = [];
  const opened = [];
  const service = {
    async createSession() {
      return { id: 'session', title: 'Session' };
    },
    async loadMessages() {
      return [...saved];
    },
    async saveMessage(_id, message) {
      saved.push(message);
    },
    async *stream(input) {
      requests.push(input);
      yield { type: 'complete', text: '收到' };
    },
  };
  const harness = {
    query,
    raw,
    references,
    initial,
    saved,
    requests,
    copied,
    opened,
  };
  function QueryPreview({ onOpenUri }) {
    const chat = useVikingBotChat({ service, initialMessages });
    useEffect(() => {
      harness.chat = chat;
    }, [chat]);
    return h(Console, {
      modes: ['conversation'],
      conversation: {
        messages: chat.messages,
        onCopy: (text) => copied.push(text),
      },
      onOpenUri: (uri) => {
        opened.push(uri);
        onOpenUri(uri);
      },
    });
  }
  return { harness, QueryPreview };
}
