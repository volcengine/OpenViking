import { useState } from 'react';
import { WikiDashboard } from '@openviking/react';
import '@openviking/react/components/wiki-dashboard/style.css';
export default function WikiList() {
  const [file, open] = useState('');
  return (
    <>
      <WikiDashboard
        kind="directory"
        data={{ files: ['summary.md'] }}
        onOpenDashboard={open}
      />
      <output>{file}</output>
    </>
  );
}
