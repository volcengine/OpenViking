import { useState } from 'react';
import { ScopeSelector, ScopeSwitcher } from '@openviking/react';
import '@openviking/react/components/scope-switcher/style.css';
const options = [
  { id: 'a', label: 'Alpha' },
  { id: 'b', label: 'Beta' },
];
export default function ScopeSelectorLocal() {
  const [key, select] = useState('a');
  return (
    <div style={{ minHeight: 160 }}>
      <ScopeSwitcher>
        <ScopeSelector trigger={{ label: 'OpenViking' }} />
        <ScopeSelector
          options={options}
          selectedKey={key}
          onSelectionChange={select}
        />
      </ScopeSwitcher>
    </div>
  );
}
