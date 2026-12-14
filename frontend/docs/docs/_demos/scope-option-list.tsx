import { useState } from 'react';
import { useLang } from '@rspress/core/runtime';
import { ScopeOptionList } from '@openviking/react/components/scope-switcher';

const options = [
  { id: 'research', label: 'Research' },
  { id: 'archive', label: 'Archive', disabled: true },
  { id: 'design', label: 'Design' },
];

export default function EmbeddedList() {
  const [value, setValue] = useState('research');
  const zh = useLang() === 'zh';
  return (
    <ScopeOptionList
      aria-label={zh ? '数据空间' : 'Data space'}
      options={options}
      selectedKey={value}
      onSelectionChange={setValue}
      renderItem={(item, label) => (
        <span
          style={{
            display: 'block',
            padding: 8,
            opacity: item.disabled ? 0.5 : 1,
            cursor: item.disabled ? 'not-allowed' : 'pointer',
          }}
        >
          {item.id === value ? <strong>{label}</strong> : label}
        </span>
      )}
    />
  );
}
