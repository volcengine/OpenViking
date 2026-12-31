import { getI18n } from '@openviking/react/i18n';
import { useState } from 'react';
import {
  VikingBot,
  type VikingBotMessage,
} from '@openviking/react/components/viking-bot';
import '@openviking/react/components/viking-bot/style.css';

export default function VikingBotBasic() {
  const zh = getI18n().language?.startsWith('zh');
  const [messages, setMessages] = useState<readonly VikingBotMessage[]>(() => [
    {
      id: 'user-1',
      role: 'user',
      createdAt: '2026-12-21T09:10:00Z',
      parts: [
        {
          type: 'text',
          text: zh
            ? '帮我梳理一下 OpenViking 资源目录的推荐组织方式。'
            : 'Help me summarize the recommended structure for OpenViking resource directories.',
        },
      ],
    },
    {
      id: 'assistant-1',
      role: 'assistant',
      createdAt: '2026-12-21T09:10:04Z',
      parts: [
        {
          type: 'text',
          format: 'markdown',
          text: zh
            ? [
                '建议按用途把上下文分成三类目录，便于检索与权限隔离：',
                '',
                '- `viking://resources/`：团队共享文档、规范、设计稿与 Wiki 编译产物',
                '- `viking://user/<id>/memories/`：个人偏好、会话沉淀与项目经验',
                '- `viking://agent/skills/`：可复用的 Agent 技能与操作清单',
                '',
                '```bash',
                'ov ls viking://resources',
                'ov find "release checklist" --scope viking://resources',
                '```',
                '',
                '你可以在下方继续输入消息，当前示例会在本地原样回复。',
              ].join('\n')
            : [
                'Organize context into three top-level areas for clearer retrieval and access control:',
                '',
                '- `viking://resources/`: shared docs, specs, design notes, and compiled Wikis',
                '- `viking://user/<id>/memories/`: personal preferences and curated experiences',
                '- `viking://agent/skills/`: reusable agent skills and runbooks',
                '',
                '```bash',
                'ov ls viking://resources',
                'ov find "release checklist" --scope viking://resources',
                '```',
                '',
                'Send another message below to test local replies without a backend.',
              ].join('\n'),
        },
      ],
    },
  ]);
  return (
    <div style={{ height: 800 }}>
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
