import { getI18n } from '@openviking/react/i18n';
import { useState } from 'react';
import {
  VikingBot,
  type VikingBotMessage,
} from '@openviking/react/components/viking-bot';
import '@openviking/react/components/viking-bot/style.css';

export default function VikingBotBasic() {
  const zh = getI18n().language?.startsWith('zh');
  const [messages, setMessages] = useState<readonly VikingBotMessage[]>([
    {
      id: 'welcome',
      role: 'assistant',
      parts: [
        {
          type: 'text',
          text: zh
            ? '试着发一条消息，我会在这里原样回复。'
            : 'Send a message to see it echoed here.',
        },
      ],
    },
  ]);
  return (
    <div style={{ height: 320 }}>
      <VikingBot
        messages={messages}
        onSend={({ text }) => {
          setMessages((previous) => [
            ...previous,
            {
              id: String(previous.length + 1),
              role: 'user',
              parts: [{ type: 'text', text }],
            },
            {
              id: String(previous.length + 2),
              role: 'assistant',
              parts: [
                {
                  type: 'text',
                  text: (zh ? '本地回复 · ' : 'Local reply · ') + text,
                  format: 'plain',
                },
              ],
            },
          ]);
        }}
      />
    </div>
  );
}
