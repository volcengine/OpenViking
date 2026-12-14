import { FilePreview } from '@openviking/react/components/file-preview';
import '@openviking/react/components/file-preview/style.css';
export default function FilePreviewLocal() {
  return (
    <FilePreview
      tabs={[
        {
          key: 'notes',
          kind: 'file',
          source: { fileName: 'notes.txt', content: 'Hello OpenViking' },
        },
      ]}
    />
  );
}
