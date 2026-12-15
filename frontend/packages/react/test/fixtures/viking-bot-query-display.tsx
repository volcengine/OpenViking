import { useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { OpenVikingProvider } from '../../src/client/provider.js';
import { FileBrowser } from '../../src/modules/file-browser/file-browser.js';
import type { FileBrowserHandle } from '../../src/modules/file-browser/types.js';
import { ConversationBot } from '../../src/components/viking-bot/viking-bot.js';
import { VikingBotMessageRow } from '../../src/components/viking-bot/ark-message-row.js';
import { resolveVikingBotLabels } from '../../src/components/viking-bot/labels.js';
import type { VikingBotMessage } from '../../src/components/viking-bot/model.js';
import { useVikingBotChat } from '../../src/modules/console/chat/use-viking-bot-chat.js';
import type {
  VikingBotChatInput,
  VikingBotChatService,
} from '../../src/modules/console/chat/types.js';
import { buildVikingBotMessage } from '../../src/modules/console/chat/viking-bot-message.js';
import {
  multipleReferences,
  resourceFetch,
} from './viking-bot-query-resources.js';
import '@arco-design/web-react/dist/css/arco.css';
import '@openviking/agentic-ui/styles/index.less';
import '../../src/components/viking-bot/style.css';
import '../../src/modules/file-browser/style.css';

const query = '我要整理一份周报/日报，并设置定时更新';
const singleReferences = [
  {
    type: 'directory' as const,
    uri: 'viking://user/default/sessions',
    name: 'sessions',
  },
];
const references =
  new URLSearchParams(window.location.search).get('references') === 'multiple'
    ? multipleReferences
    : singleReferences;
const raw = buildVikingBotMessage(query, references);
const initial: VikingBotMessage = {
  id: 'history',
  role: 'user',
  createdAt: '2026-12-07T08:00:00Z',
  parts: [{ type: 'text', text: raw, format: 'markdown' }],
};
const initialMessages = [initial];
const saved: VikingBotMessage[] = [];
const requests: VikingBotChatInput[] = [];
const copied: string[] = [];
const opened: string[] = [];
const service: VikingBotChatService = {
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
const labels = resolveVikingBotLabels();
const harness = {
  query,
  raw,
  references,
  initial,
  saved,
  requests,
  copied,
  opened,
  ready: false,
};

function Preview() {
  const chat = useVikingBotChat({ service, initialMessages });
  const [draft, setDraft] = useState('');
  const [uri, setUri] = useState('');
  const browser = useRef<FileBrowserHandle>(null);
  const openUri = (next: string) => {
    opened.push(next);
    void browser.current?.openResource(next);
  };
  // Keep the harness stable while React commits replacement chat snapshots.
  Object.assign(harness, { chat });
  Object.assign(window, { queryDisplayTest: harness });
  // Synchronize the external test harness after the controller's subscription
  // starts; DOM commits alone do not mean its passive effects have run.
  // Release readiness when this controller is replaced or unmounted.
  useEffect(() => {
    harness.ready = true;
    return () => {
      harness.ready = false;
    };
  }, [chat.send]);
  return (
    <div
      style={{
        display: 'grid',
        gridTemplateColumns: 'minmax(0, 1fr) 480px',
        height: 660,
        maxWidth: 1280,
        margin: '16px auto',
      }}
    >
      <FileBrowser
        ref={browser}
        readOnly
        slots={{ dashboard: null }}
        uri={uri}
        onNavigate={({ uri: next, kind }) => {
          if (kind === 'missing' || kind === 'reselect') return;
          if (next) setUri(next);
        }}
        defaultExpansion="viking://user/default/sessions"
      />
      <ConversationBot
        messages={chat.messages}
        draft={draft}
        onDraftChange={setDraft}
        onSend={async (input) => {
          const delivered = await chat.send({ ...input, references });
          if (delivered) setDraft('');
        }}
        onCopy={(text) => copied.push(text)}
        onOpenUri={openUri}
        slots={{
          messageList: (
            <div className="ov-viking-bot__list">
              {chat.messages.map((message) => (
                <VikingBotMessageRow
                  key={message.id}
                  message={message}
                  labels={labels}
                  locale="zh-CN"
                  onCopy={(text) => copied.push(text)}
                  onOpenUri={openUri}
                />
              ))}
            </div>
          ),
        }}
        style={{ width: 480, height: 660 }}
      />
    </div>
  );
}

document.body.style.margin = '0';
document.body.style.background = '#ffffff';
globalThis.fetch ??= async () => {
  throw new Error('Unexpected network request in the query display fixture');
};
createRoot(document.getElementById('root')!).render(
  <OpenVikingProvider fetch={resourceFetch} userId="default">
    <Preview />
  </OpenVikingProvider>,
);
