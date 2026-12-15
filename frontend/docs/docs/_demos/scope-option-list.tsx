import { IconCheck } from '@arco-design/web-react/icon';
import { useState } from 'react';
import { useLang } from '@rspress/core/runtime';
import { ScopeOptionList } from '@openviking/react/components/scope-switcher';

import '@openviking/react/components/scope-switcher/style.css';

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
          className="ov-demo-option"
          data-disabled={item.disabled}
          data-selected={item.id === value}
        >
          {label}
          {item.disabled && (
            <span className="ov-demo-hint">
              {zh ? '不可用' : 'Unavailable'}
            </span>
          )}
          {item.id === value && <IconCheck aria-hidden />}
        </span>
      )}
    />
  );
}
