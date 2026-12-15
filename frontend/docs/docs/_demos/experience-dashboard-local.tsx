import { useState } from 'react';
import { ExperienceDashboard } from '@openviking/react/components/experience-dashboard';
import '@openviking/react/components/experience-dashboard/style.css';

const uri = 'viking://user/default/memories/experiences';
const data = {
  experiences: [
    {
      name: 'Release checklist',
      uri: uri + '/release-check.md',
      injectionCount: 28,
      recallCount: 42,
      trajectoryCount: 6,
    },
    {
      name: 'API review',
      uri: uri + '/api-review.md',
      injectionCount: 12,
      recallCount: 23,
      trajectoryCount: 4,
    },
    {
      name: 'UI regression',
      uri: uri + '/regression.md',
      injectionCount: 8,
      recallCount: 15,
      trajectoryCount: 3,
    },
  ],
};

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
      {path && <output>{path}</output>}
    </>
  );
}
