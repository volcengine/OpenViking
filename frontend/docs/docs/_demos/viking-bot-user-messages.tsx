import { useState } from 'react';
import { VikingBot } from '@openviking/react/components/viking-bot';
import type { VikingBotMessage } from '@openviking/react/components/viking-bot';
import '@openviking/react/components/viking-bot/style.css';

const messages: readonly VikingBotMessage[] = [
  {
    id: 'short',
    role: 'user',
    createdAt: '2026-11-09T03:04:00Z',
    parts: [{ type: 'text', text: '你好' }],
  },
  {
    id: 'with-files',
    role: 'user',
    createdAt: '2026-11-09T03:05:00Z',
    parts: [
      {
        type: 'attachment',
        name: 'README.md',
        uri: 'viking://resources/README.md',
      },
      {
        type: 'attachment',
        name: 'notes.md',
        uri: 'viking://resources/notes.md',
      },
      {
        type: 'attachment',
        name: 'report.pdf',
        uri: 'viking://resources/report.pdf',
      },
      {
        type: 'text',
        format: 'plain',
        text: '请整理这些资料，并保留来源。\nhttps://example.com/resources/a-long-path-without-spaces-to-check-message-wrapping',
      },
    ],
  },
  {
    id: 'files-only',
    role: 'user',
    createdAt: '2026-11-09T03:06:00Z',
    parts: [
      {
        type: 'attachment',
        name: 'summary.md',
        uri: 'viking://resources/summary.md',
      },
    ],
  },
  {
    id: 'assistant-summary',
    role: 'assistant',
    createdAt: '2026-11-09T03:06:15Z',
    parts: [
      {
        type: 'text',
        format: 'markdown',
        text: [
          '已收到上述 4 份附件，整理要点如下：',
          '',
          '1. `README.md` 与 `notes.md` 归入基础背景章节；',
          '2. `report.pdf` 中的指标数据已标注原始 URI；',
          '3. `summary.md` 作为最终摘要模板保留。',
        ].join('\n'),
      },
    ],
  },
];

export default function VikingBotUserMessages() {
  const [result, setResult] = useState('');
  return (
    <>
      <div style={{ height: 800 }}>
        <VikingBot
          messages={messages}
          onOpenUri={setResult}
          onCopy={setResult}
        />
      </div>
      <output
        aria-live="polite"
        style={{
          display: 'block',
          overflowWrap: 'anywhere',
          whiteSpace: 'pre-wrap',
        }}
      >
        {result}
      </output>
    </>
  );
}
