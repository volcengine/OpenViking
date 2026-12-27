import { useState } from 'react';
import { getI18n } from '@openviking/react/i18n';
import {
  CommandConsole,
  type CommandConsoleRecord,
} from '@openviking/react/components/command-console';
import '@openviking/react/components/command-console/style.css';

export default function CommandConsoleLocal() {
  const zh = getI18n().language?.startsWith('zh');
  const [records, setRecords] = useState<CommandConsoleRecord[]>(() => [
    {
      id: '0',
      command: 'ov ls viking://resources/notes',
      status: 'success',
      createdAt: '10:20',
      content: {
        variant: 'text',
        text: 'README.md     release-plan.md     architecture.md     metrics.csv',
      },
    },
    {
      id: '1',
      command: 'ov stat viking://resources/notes/release-plan.md',
      status: 'success',
      createdAt: '10:21',
      content: {
        variant: 'status',
        title: 'release-plan.md',
        rows: [
          { label: 'URI', value: 'viking://resources/notes/release-plan.md' },
          { label: zh ? '类型' : 'Type', value: zh ? '文件' : 'file' },
          { label: zh ? '大小' : 'Size', value: '4.2 KB' },
          { label: zh ? '更新时间' : 'Updated', value: '2026-12-21 10:15' },
        ],
      },
    },
    {
      id: '2',
      command:
        'ov find "release verification" --scope viking://resources/notes',
      status: 'success',
      createdAt: '10:22',
      content: {
        variant: 'search-list',
        summary: zh
          ? '检索范围：viking://resources/notes · 2 条结果'
          : 'Scope: viking://resources/notes · 2 hits',
        items: [
          {
            id: 'hit-1',
            title: 'viking://resources/notes/release-plan.md',
            uri: 'viking://resources/notes/release-plan.md',
            levelLabel: 'L2',
            typeLabel: zh ? '文件' : 'file',
            scoreLabel: '0.94',
            preview: zh
              ? '发布检查清单：冻结分支、冒烟验证、发布公告与回滚预案。'
              : 'Release checklist: freeze branch, run smoke checks, publish, and keep rollback ready.',
          },
          {
            id: 'hit-2',
            title: 'viking://resources/notes/README.md',
            uri: 'viking://resources/notes/README.md',
            levelLabel: 'L1',
            typeLabel: zh ? '文件' : 'file',
            scoreLabel: '0.81',
            preview: zh
              ? '包含工作区结构说明与常用 CLI 入口。'
              : 'Covers workspace structure and common CLI entry points.',
          },
        ],
      },
    },
  ]);
  return (
    <div style={{ height: 800 }}>
      <CommandConsole
        records={records}
        onSubmit={(command) => {
          setRecords((list) => [
            ...list,
            {
              id: String(list.length),
              command,
              status: 'success',
              content: {
                variant: 'text',
                text: getI18n().language?.startsWith('zh')
                  ? '已在本地记录命令，未发送请求。'
                  : 'Command recorded locally. No request was sent.',
              },
            },
          ]);
        }}
      />
    </div>
  );
}
