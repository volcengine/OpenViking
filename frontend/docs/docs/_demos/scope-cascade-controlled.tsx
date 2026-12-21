import { useState } from 'react';
import { ScopeCascade } from '@openviking/react/modules/scope-cascade';
import '@openviking/react/modules/scope-cascade/style.css';

const spaces = Array.from({ length: 12 }, (_, i) => ({
  id: String(i + 1),
  label: 'Space ' + (i + 1),
}));

export default function ControlledScope() {
  const [selectedKey, select] = useState('3');
  return (
    <div className="ov-demo-scope">
      <ScopeCascade
        levels={[
          { trigger: { label: 'Research' } },
          { options: spaces, selectedKey, onSelectionChange: select },
        ]}
      />
    </div>
  );
}
