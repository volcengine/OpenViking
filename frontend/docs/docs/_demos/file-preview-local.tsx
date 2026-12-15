import { FilePreview } from '@openviking/react/components/file-preview';
import '@openviking/react/components/file-preview/style.css';

const content = [
  'project: OpenViking UI',
  'environment: demo',
  '',
  'preview:',
  '  formats: [markdown, yaml, csv]',
  '  readOnly: true',
].join('\n');

export default function FilePreviewLocal() {
  return (
    <div style={{ height: 292 }}>
      <FilePreview
        tabs={[
          {
            key: 'preview',
            kind: 'file',
            source: { fileName: 'preview.yaml', content },
          },
        ]}
      />
    </div>
  );
}
