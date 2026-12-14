import { useState } from 'react';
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
    options([library + '-space'], signal),
  loadUsers: (_library: string, space: string, signal: AbortSignal) =>
    options(space === 'Alpha-space' ? ['Alice', 'Bob'] : [], signal),
};
export default function CascadeLocal() {
  const [selection, change] = useState<ScopeCascadeSelection | null>(null);
  return (
    <div style={{ minHeight: 180 }}>
      <ScopeCascade {...source} onSelectionChange={change} />
      <output>{JSON.stringify(selection)}</output>
    </div>
  );
}
