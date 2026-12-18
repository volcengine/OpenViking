import { Button, Select } from '@arco-design/web-react';

import { useLang } from '@rspress/core/runtime';
import { useState } from 'react';
import { FileTree } from '@openviking/react/components/file-tree';
import type { FileTreeProps } from '@openviking/react/components/file-tree';
import '@openviking/react/components/file-tree/style.css';

const rows = [
  { name: 'notes.md', depth: 0 },
  {
    name: 'release-notes-with-a-long-file-name-for-horizontal-scrolling.md',
    depth: 2,
  },
  { name: 'summary.md', depth: 1 },
  { name: 'deeply-nested-note.md', depth: 24 },
].map(({ name, depth }) => ({
  kind: 'entry' as const,
  type: 'file' as const,
  id: name,
  uri: `viking://resources/${name}`,
  name,
  depth,
  levelLabel: 'L0',
}));

export default function FileTreeTrailing() {
  const locale = useLang() === 'zh' ? 'zh-CN' : 'en-US';
  const text =
    locale === 'zh-CN'
      ? {
          position: '行尾位置',
          viewport: '可视区域右侧',
          row: '完整行末尾',
          open: '打开',
          opened: '已打开',
        }
      : {
          position: 'Trailing position',
          viewport: 'Visible right edge',
          row: 'Full row end',
          open: 'Open',
          opened: 'Opened',
        };
  const [position, setPosition] =
    useState<NonNullable<FileTreeProps['rowTrailingPosition']>>('viewport-end');
  const [selectedKey, setSelectedId] = useState<string | null>(null);
  const [opened, setOpened] = useState('');
  return (
    <div>
      <div className="ov-demo-field">
        {text.position}{' '}
        <Select
          aria-label={text.position}
          style={{ width: 180, maxWidth: '100%' }}
          value={position}
          onChange={(next: unknown) => {
            if (next === 'row-end' || next === 'viewport-end')
              setPosition(next);
          }}
        >
          <Select.Option value="viewport-end">{text.viewport}</Select.Option>
          <Select.Option value="row-end">{text.row}</Select.Option>
        </Select>
      </div>
      <div style={{ height: 180, maxWidth: 360, marginTop: 12 }}>
        <FileTree
          rows={rows}
          selectedKey={selectedKey}
          rowTrailingPosition={position}
          onRowSelect={(row) => setSelectedId(row.id)}
          slots={{
            rowTrailing: ({ row }) => (
              <Button
                size="small"
                onClick={(event) => {
                  event.stopPropagation();
                  setOpened(row.name);
                }}
              >
                {text.open}
              </Button>
            ),
          }}
        />
      </div>
      <p role="status">{opened ? `${text.opened}: ${opened}` : ''}</p>
    </div>
  );
}
