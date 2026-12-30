import { FilePreview } from '@openviking/react/components/file-preview';
import '@openviking/react/components/file-preview/style.css';

const content = [
  '# OpenViking Workspace Configuration',
  'project: OpenViking UI',
  'version: "0.6.0"',
  'environment: production',
  '',
  'server:',
  '  baseUrl: https://ov.example.com',
  '  timeoutMs: 15000',
  '  credentials: include',
  '',
  'storage:',
  '  rootUri: viking://resources',
  '  namespaces:',
  '    - viking://resources/handbook',
  '    - viking://user/alice/memories',
  '    - viking://agent/skills',
  '',
  'preview:',
  '  formats:',
  '    - markdown',
  '    - yaml',
  '    - json',
  '    - csv',
  '    - pdf',
  '  readOnly: true',
  '  maxInlineSizeKb: 512',
  '',
  'retrieval:',
  '  hybridSearch: true',
  '  topK: 12',
  '  scoreThreshold: 0.65',
  '',
  'observability:',
  '  analytics: enabled',
  '  monitoring: enabled',
].join('\n');

export default function FilePreviewLocal() {
  return (
    <div style={{ height: 800 }}>
      <FilePreview
        tabs={[
          {
            key: 'preview',
            kind: 'file',
            source: {
              fileName: 'openviking.yaml',
              path: 'viking://resources/openviking.yaml',
              content,
            },
          },
        ]}
      />
    </div>
  );
}
