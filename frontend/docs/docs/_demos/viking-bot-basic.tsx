import { useLang } from '@rspress/core/runtime';
import { useState } from 'react';
import {
  VikingBot,
  type VikingBotMessage,
} from '@openviking/react/components/viking-bot';
import '@openviking/react/components/viking-bot/style.css';

export default function VikingBotBasic() {
  const [messages, setMessages] = useState<readonly VikingBotMessage[]>([]);
  const zh = useLang() === 'zh';
  return (
    <div style={{ height: 440 }}>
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
