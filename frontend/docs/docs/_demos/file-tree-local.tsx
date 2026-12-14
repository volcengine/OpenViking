import { useState } from 'react';
import {
  FileTree,
  toFileTreeRows,
} from '@openviking/react/components/file-tree';
import '@openviking/react/components/file-tree/style.css';
const root = 'viking://resources/notes';
const entries = [{ uri: root, children: [{ uri: root + '/README.md' }] }];
export default function FileTreeLocal() {
  const [expanded, setExpanded] = useState(true);
  return (
    <FileTree
      rows={toFileTreeRows(entries, new Set(expanded ? [root] : []))}
      onToggleExpand={() => setExpanded((open) => !open)}
    />
  );
}
