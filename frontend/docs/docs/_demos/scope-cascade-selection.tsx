import { useLang } from '@rspress/core/runtime';
import { useState } from 'react';
import {
  ScopeCascade,
  type ScopeCascadeSelection,
} from '@openviking/react/modules/scope-cascade';
import '@openviking/react/modules/scope-cascade/style.css';

const api = {
  loadLibraries: () => Promise.resolve([{ id: 'demo', label: 'Demo library' }]),
  loadSpaces: () => Promise.resolve([{ id: 'public', label: 'Public space' }]),
  loadUsers: () =>
    Promise.resolve([
      { id: 'alice', label: 'Alice' },
      { id: 'bob', label: 'Bob' },
    ]),
};
export default function ScopeCascadeSelectionDemo() {
  const locale = useLang() === 'zh' ? 'zh-CN' : 'en-US';
  const [selection, setSelection] = useState<ScopeCascadeSelection | null>(
    null,
  );
  return (
    <div className="ov-demo-scope">
      <ScopeCascade locale={locale} {...api} onSelectionChange={setSelection} />
      <p role="status">
        {selection
          ? `${selection.libraryId} / ${selection.spaceId} / ${selection.userId}`
          : locale === 'zh-CN'
            ? '尚未选齐'
            : 'Selection incomplete'}
      </p>
    </div>
  );
}
