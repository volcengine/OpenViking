import { FilePreview } from '@openviking/react/components/file-preview';
import { initI18n } from '@openviking/react/i18n';
import type { ReactElement } from 'react';
import { useState } from 'react';
import { createRoot } from 'react-dom/client';

void initI18n('en');

const level = (key: string, content: string) => ({
  key,
  label: key,
  source: { content, fileName: `${key}.md` },
});

function CancelCase() {
  const [active, setActive] = useState('L0');
  return (
    <FilePreview
      tabs={[
        {
          kind: 'file',
          key: 'guide',
          source: { content: '# A body', fileName: 'a.md' },
          activeLevelKey: active,
          onActiveLevelChange: setActive,
          loading: active === 'L1',
          levels: [level('L0', '# A body'), level('L1', '# B')],
        },
      ]}
    />
  );
}

function SnapshotCase() {
  const [active, setActive] = useState('L0');
  const [bReady, setBReady] = useState(false);
  const [cReady, setCReady] = useState(false);
  const host = window as unknown as {
    __setBReady: () => void;
    __setCReady: () => void;
  };
  host.__setBReady = () => setBReady(true);
  host.__setCReady = () => setCReady(true);
  return (
    <FilePreview
      tabs={[
        {
          kind: 'file',
          key: 'guide',
          source: { content: '# A body', fileName: 'a.md' },
          activeLevelKey: active,
          onActiveLevelChange: setActive,
          loading: (active === 'L1' && !bReady) || (active === 'L2' && !cReady),
          levels: [
            level('L0', '# A body'),
            level('L1', bReady ? '# B body' : '# B placeholder'),
            level('L2', '# C body'),
          ],
        },
      ]}
    />
  );
}

function ConfirmCase() {
  const [active, setActive] = useState('L0');
  const small = level('L0', '# Small file');
  const large = level(
    'L1',
    `# Large file\n\n<!--${'x'.repeat(5 * 1024 * 1024)}-->`,
  );
  const levels = [
    {
      ...small,
      source: { ...small.source, path: 'viking://resources/small.md' },
    },
    {
      ...large,
      source: {
        ...large.source,
        fileName: 'large.md',
        path: 'viking://resources/deep/large.md',
      },
    },
  ];
  return (
    <FilePreview
      tabs={[
        {
          kind: 'file',
          key: 'guide',
          source: levels[0].source,
          activeLevelKey: active,
          onActiveLevelChange: setActive,
          operations: { openParent: () => {} },
          slots: {
            confirmFallback: ({ onConfirm, onCancel }) => (
              <>
                <button type="button" onClick={onConfirm}>
                  Continue preview
                </button>
                <button type="button" onClick={onCancel}>
                  Cancel preview
                </button>
              </>
            ),
          },
          levels,
        },
      ]}
    />
  );
}

const pendingSource = {
  fileName: 'pending.md',
  path: 'viking://resources/deep/pending.md',
  content: '# Preview',
};
const pathOperations = { openParent: () => {} };

function NoActionsCase() {
  return (
    <>
      <FilePreview
        tabs={[
          {
            kind: 'file',
            key: 'file',
            source: pendingSource,
            operations: pathOperations,
            slots: { actions: null },
          },
        ]}
      />
      <FilePreview
        tabs={[
          {
            kind: 'directory',
            key: 'directory',
            levels: [
              {
                key: 'L0',
                label: 'L0',
                source: {
                  fileName: 'pending',
                  fileType: 'markdown',
                  path: 'viking://resources/deep/pending',
                  content: '# Summary',
                },
              },
            ],
            operations: pathOperations,
            slots: { actions: null },
          },
        ]}
      />
    </>
  );
}

function EditLoadCase() {
  return (
    <FilePreview
      tabs={[
        {
          kind: 'file',
          key: 'file',
          source: pendingSource,
          operations: pathOperations,
          editing: {
            loadContent: () =>
              new Promise<string>((_, reject) => {
                (
                  window as unknown as { __rejectEdit: () => void }
                ).__rejectEdit = () => reject(new Error('Cannot read file'));
              }),
            save: async () => {},
          },
        },
      ]}
    />
  );
}

const cases: Record<string, () => ReactElement> = {
  cancel: CancelCase,
  snapshot: SnapshotCase,
  confirm: ConfirmCase,
  'no-actions': NoActionsCase,
  'edit-load': EditLoadCase,
};

const Case = cases[new URLSearchParams(location.search).get('case') ?? ''];
createRoot(document.getElementById('root')!).render(Case ? <Case /> : null);
