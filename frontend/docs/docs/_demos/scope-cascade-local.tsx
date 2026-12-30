import { useState } from 'react';
import { getI18n } from '@openviking/react/i18n';
import {
  ScopeCascade,
  type ScopeCascadeSelection,
} from '@openviking/react/modules/scope-cascade';
import '@openviking/react/modules/scope-cascade/style.css';

async function options(ids: string[], signal: AbortSignal) {
  await Promise.resolve();
  signal.throwIfAborted();
  return ids.map((id) => ({ id, label: id }));
}
const source = {
  loadLibraries: (signal: AbortSignal) => options(['Alpha', 'Beta'], signal),
  loadSpaces: (library: string, signal: AbortSignal) =>
    options([library === 'Alpha' ? 'Research' : 'Archive'], signal),
  loadUsers: (_library: string, space: string, signal: AbortSignal) =>
    options(space === 'Research' ? ['Alice', 'Bob'] : [], signal),
};
export default function CascadeLocal() {
  const [selection, change] = useState<ScopeCascadeSelection | null>(null);
  const zh = getI18n().language?.startsWith('zh');
  return (
    <div className="ov-demo-scope">
      <ScopeCascade loaders={source} onSelectionChange={change} />
      <output>
        {selection && (zh ? '当前身份 · ' : 'Active scope · ')}
        {selection
          ? [selection.libraryId, selection.spaceId, selection.userId].join(
              ' / ',
            )
          : zh
            ? '尚未选齐库、空间和用户'
            : 'Selection incomplete'}
      </output>
    </div>
  );
}
