import { useState } from 'react';
import { ScopeSelector, ScopeSwitcher } from '@openviking/react';
import '@openviking/react/components/scope-switcher/style.css';
const options = [
  { id: 'a', label: 'Research' },
  { id: 'b', label: 'Design' },
];
export default function ScopeSelectorLocal() {
  const [key, select] = useState('a');
  return (
    <div className="ov-demo-scope">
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
