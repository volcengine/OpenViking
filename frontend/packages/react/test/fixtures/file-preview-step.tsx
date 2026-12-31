import { createRoot } from 'react-dom/client';
import { FilePreview } from '@openviking/react/components/file-preview';
import type { FilePreviewFileTab } from '@openviking/react/components/file-preview';

const raw = 'ISO-10303-21;HEADER;ENDSEC;DATA;ENDSEC;END-ISO-10303-21;';
const mode =
  new URLSearchParams(window.location.search).get('mode') ?? 'binary';

const source =
  mode === 'explicit-text'
    ? { fileName: 'part.stp', fileType: 'text', content: raw }
    : mode === 'string-fallback'
      ? { fileName: 'part.stp', content: raw }
      : {
          fileName: 'part.StP',
          file: new File([raw], 'part.StP', { type: 'text/plain' }),
        };

const tab: FilePreviewFileTab = {
  key: 'part',
  title: source.fileName,
  kind: 'file',
  source,
  slots: {
    unsupportedFallback: <div data-fallback="step" />,
    downloadFallback: ({ reason }) => <div data-download-reason={reason} />,
  },
};

createRoot(document.getElementById('root')!).render(
  <FilePreview tabs={[tab]} />,
);
