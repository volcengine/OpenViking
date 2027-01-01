import { useState } from 'react';
import type {
  VikingBotReference,
  VikingBotSession,
  VikingBotMessage,
} from '@openviking/react/components/viking-bot';
import { VikingBotIcon } from '@openviking/react/icons';

/** Fixed offline data; the host owns real conversations. */
export function useConsoleConversation(
  zh: boolean,
): import('@openviking/react/modules/console').ConsoleHostConversation {
  const [draft, setDraft] = useState('');
  const [selected, setSelected] = useState<readonly VikingBotReference[]>([]);
  const [local, setLocal] = useState<readonly VikingBotMessage[]>([]);
  const [sessions] = useState<readonly VikingBotSession[]>([
    {
      id: 'session_20261109030400_6c4ebf',
      title: zh ? '整理项目资料' : 'Organize project resources',
      updatedAt: '2026-11-09T03:04:00Z',
    },
    {
      id: 'docs-report',
      title: zh ? '查看日报内容' : 'Review daily report',
      updatedAt: '2026-11-08T09:16:00Z',
    },
  ]);
  const [activeKey, setCurrentId] = useState<string>();
  const [expanded, setExpanded] = useState(true);
  const reset = (id?: string) => {
    setCurrentId(id);
    setDraft('');
    setLocal([]);
    setSelected([]);
  };
  const prompts: readonly [string, string] = zh
    ? [
        '将选中目录中的文件整理成 Wiki。',
        '基于选中的目录生成日报，并设置定时更新',
      ]
    : [
        'Organize the files in the selected directory into a Wiki.',
        'Create a daily report from the selected directory and schedule updates.',
      ];
  return {
    messages: [
      ...((activeKey === 'session_20261109030400_6c4ebf'
        ? [
            {
              id: 'demo-user',
              role: 'user',
              parts: [{ type: 'text', text: prompts[0] }],
            },
            {
              id: 'demo-assistant',
              role: 'assistant',
              parts: [
                {
                  type: 'tool',
                  id: 'list',
                  name: 'List files',
                  status: 'completed',
                  durationMs: 5000,
                },
                {
                  type: 'text',
                  text: zh
                    ? '我已查看目录中的资料。接下来会创建 Wiki 索引，保留来源和文档关联。'
                    : 'I checked the directory. Next I will create a Wiki index and preserve the source links.',
                },
                {
                  type: 'tool',
                  id: 'index',
                  name: 'Write Wiki index',
                  status: 'completed',
                  durationMs: 9000,
                },
                {
                  type: 'text',
                  text: zh
                    ? 'Wiki 索引已生成，可以从目录查看。'
                    : 'The Wiki index is ready to view in the directory.',
                },
              ],
            },
          ]
        : []) as VikingBotMessage[]),
      ...local,
    ],
    draft,
    onDraftChange: setDraft,
    onSend: ({ text, references }) => {
      setLocal((previous) => [
        ...previous,
        {
          role: 'user',
          id: 'local-' + previous.length,
          parts: [{ type: 'text', text }],
          references,
        },
        {
          role: 'assistant',
          id: 'reply-' + previous.length,
          parts: [
            {
              type: 'text',
              text: zh
                ? '本地示例已收到消息。'
                : 'Message received by the local demo.',
            },
          ],
        },
      ]);
      setDraft('');
      setSelected([]);
    },
    quickInputs: [
      {
        id: 'wiki',
        label: 'Wiki',
        prompt: prompts[0],
        icon: (
          <VikingBotIcon
            name="book"
            width={14}
            height={14}
            viewBox="-0.833333 -2.357143 16 16"
            strokeWidth={8 / 7}
          />
        ),
      },
      {
        id: 'report',
        label: zh ? '定时日报' : 'Scheduled report',
        prompt: prompts[1],
        icon: <VikingBotIcon name="report" width={14} height={14} />,
      },
    ],
    sessions: {
      items: sessions,
      activeKey,
      currentUri: activeKey ? `viking://session/${activeKey}` : undefined,
      // 与内置对话一致：新建只清空当前会话，真正的会话在首次发送时才创建。
      // Like the built-in conversation, starting anew only clears the current
      // session; a real session is created on the first send.
      onNew: () => reset(),
      onActiveChange: reset,
    },
    references: {
      value: selected,
      onChange: setSelected,
      onExpand: () => setExpanded((value) => !value),
      rows: [
        {
          kind: 'entry',
          id: 'demo',
          depth: 0,
          uri: 'viking://resources/demo',
          name: 'demo',
          type: 'directory',
          expanded,
          hasChildren: true,
        },
        ...(expanded
          ? [
              {
                kind: 'entry' as const,
                id: 'notes',
                depth: 1,
                uri: 'viking://resources/demo/notes.md',
                name: 'notes.md',
                type: 'file' as const,
              },
            ]
          : []),
      ],
    },
  };
}
