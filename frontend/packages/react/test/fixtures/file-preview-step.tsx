import { createRoot } from 'react-dom/client';
import { FilePreview } from '@openviking/react/components/file-preview';
import type { FilePreviewFileTab } from '@openviking/react/components/file-preview';

const raw = 'ISO-10303-21;HEADER;ENDSEC;DATA;ENDSEC;END-ISO-10303-21;';
const source = {
  fileName: 'part.StP',
  file: new File([raw], 'part.StP', { type: 'text/plain' }),
};
const tab: FilePreviewFileTab = {
  key: 'part',
  title: source.fileName,
  kind: 'file',
  source,
  slots: { unsupportedFallback: <div data-fallback="step" /> },
};
createRoot(document.getElementById('root')!).render(
  <FilePreview tabs={[tab]} />,
);
