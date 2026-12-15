import { useState } from 'react';
import {
  FileTree,
  toFileTreeRows,
} from '@openviking/react/components/file-tree';
import '@openviking/react/components/file-tree/style.css';

const root = 'viking://resources/notes';
const entries = [
  {
    uri: root,
    children: [
      { uri: root + '/README.md' },
      { uri: root + '/release-plan.md' },
      { uri: root + '/metrics.csv' },
    ],
  },
];

export default function FileTreeLocal() {
  const [expanded, setExpanded] = useState(true);
  const [selected, setSelected] = useState(root + '/README.md');
  return (
    <FileTree
      rows={toFileTreeRows(entries, new Set(expanded ? [root] : []))}
      selectedKey={selected}
      onRowSelect={(row) => setSelected(row.id)}
      onToggleExpand={() => setExpanded((open) => !open)}
    />
  );
}
