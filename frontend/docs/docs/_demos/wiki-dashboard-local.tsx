import { useState } from 'react';
import { WikiDashboard } from '@openviking/react/components/wiki-dashboard';
import '@openviking/react/components/wiki-dashboard/style.css';

const root = 'viking://resources/handbook';
const files = [root + '/release.md', root + '/review.md'];

export default function WikiList() {
  const [file, open] = useState('');
  return (
    <>
      <WikiDashboard
        kind="directory"
        data={{ files, conflictFileCount: files.length }}
        onOpenDashboard={open}
      />
      {file && <output>{file}</output>}
    </>
  );
}
