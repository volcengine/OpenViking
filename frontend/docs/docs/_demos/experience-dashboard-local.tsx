import { useState } from 'react';
import { ExperienceDashboard } from '@openviking/react';
import '@openviking/react/components/experience-dashboard/style.css';
const uri = 'viking://user/default/memories/experiences';
const data = { experiences: [{ name: 'Notes', uri: uri + '/notes.md' }] };
export default function ExperienceList() {
  const [path, open] = useState('');
  return (
    <>
      <ExperienceDashboard
        kind="directory"
        uri={uri}
        data={data}
        onOpenUri={open}
      />
      <output>{path}</output>
    </>
  );
}
