import { useState } from 'react';
import {
  FileTree,
  toFileTreeRows,
} from '@openviking/react/components/file-tree';
import '@openviking/react/components/file-tree/style.css';

const RESOURCES = 'viking://resources';
const HANDBOOK = `${RESOURCES}/handbook`;
const API_DOCS = `${RESOURCES}/api`;
const MEMORIES = 'viking://user/alice/memories';
const EXPERIENCES = `${MEMORIES}/experiences`;
const SKILLS = 'viking://agent/skills';

const entries = [
  {
    uri: RESOURCES,
    children: [
      {
        uri: HANDBOOK,
        children: [
          { uri: `${HANDBOOK}/README.md` },
          { uri: `${HANDBOOK}/release-plan.md` },
          { uri: `${HANDBOOK}/architecture.md` },
          { uri: `${HANDBOOK}/onboarding-checklist.md` },
          { uri: `${HANDBOOK}/metrics.csv` },
        ],
      },
      {
        uri: API_DOCS,
        children: [
          { uri: `${API_DOCS}/filesystem.md` },
          { uri: `${API_DOCS}/search.md` },
          { uri: `${API_DOCS}/openapi.yaml` },
        ],
      },
      { uri: `${RESOURCES}/design-tokens.json` },
    ],
  },
  {
    uri: MEMORIES,
    children: [
      { uri: `${MEMORIES}/profile.md` },
      { uri: `${MEMORIES}/preferences.md` },
      {
        uri: EXPERIENCES,
        children: [
          { uri: `${EXPERIENCES}/file-tree-performance.md` },
          { uri: `${EXPERIENCES}/release-verification.md` },
          { uri: `${EXPERIENCES}/theme-token-alignment.md` },
        ],
      },
    ],
  },
  {
    uri: SKILLS,
    children: [
      { uri: `${SKILLS}/wiki-compile.md` },
      { uri: `${SKILLS}/code-review.md` },
      { uri: `${SKILLS}/docs-audit.md` },
    ],
  },
];

export default function FileTreeLocal() {
  const [expanded, setExpanded] = useState<Set<string>>(
    () =>
      new Set([RESOURCES, HANDBOOK, API_DOCS, MEMORIES, EXPERIENCES, SKILLS]),
  );
  const [selected, setSelected] = useState(`${HANDBOOK}/README.md`);
  return (
    <div
      style={{
        height: 800,
        maxWidth: 380,
        border: '1px solid var(--color-border-2)',
        borderRadius: 8,
        overflow: 'hidden',
      }}
    >
      <FileTree
        rows={toFileTreeRows(entries, expanded)}
        selectedKey={selected}
        onRowSelect={(row) => setSelected(row.id)}
        onToggleExpand={(row) =>
          setExpanded((current) => {
            const next = new Set(current);
            if (!next.delete(row.uri)) next.add(row.uri);
            return next;
          })
        }
      />
    </div>
  );
}
