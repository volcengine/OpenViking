import { Button } from '@arco-design/web-react';

import { getI18n } from '@openviking/react/i18n';
import { useState } from 'react';
import { VikingBotComposer } from '@openviking/react/components/viking-bot';
import type { VikingBotReference } from '@openviking/react/components/viking-bot';
import '@openviking/react/components/viking-bot/style.css';

const INITIAL: VikingBotReference[] = [
  { name: 'project', type: 'directory', uri: 'viking://resources/project' },
  {
    name: 'README.md',
    type: 'file',
    uri: 'viking://resources/project/README.md',
  },
  {
    name: 'README.md',
    type: 'file',
    uri: 'viking://resources/other-project/README.md',
  },
  {
    name: 'report.pdf',
    type: 'file',
    uri: 'viking://resources/project/report.pdf',
  },
  {
    name: 'archive',
    type: 'directory',
    uri: 'viking://resources/project/archive',
  },
  {
    name: 'notes.md',
    type: 'file',
    uri: 'viking://resources/project/archive/notes.md',
  },
  {
    name: 'data.json',
    type: 'file',
    uri: 'viking://resources/project/archive/data.json',
  },
];
const ROWS = INITIAL.map((item) => ({
  ...item,
  kind: 'entry' as const,
  id: item.uri,
  depth: 0,
}));

export default function VikingBotReferences() {
  const lang = getI18n().language?.startsWith('zh') ? 'zh' : 'en';
  const text = {
    zh: { reset: '重置示例引用' },
    en: { reset: 'Reset example references' },
  }[lang];
  const [selected, setSelected] =
    useState<readonly VikingBotReference[]>(INITIAL);
  const [draft, setDraft] = useState('');
  const [result, setResult] = useState('');
  return (
    <>
      <Button htmlType="button" onClick={() => setSelected(INITIAL)}>
        {text.reset}
      </Button>
      <div style={{ height: 800 }}>
        <VikingBotComposer
          value={draft}
          onChange={setDraft}
          references={{ rows: ROWS, value: selected, onChange: setSelected }}
          onOpenUri={setResult}
          onSend={(value) => {
            setResult(JSON.stringify(value, null, 2));
            setDraft('');
            setSelected([]);
          }}
        />
      </div>
      <output
        aria-live="polite"
        style={{
          display: 'block',
          whiteSpace: 'pre-wrap',
          overflowWrap: 'anywhere',
        }}
      >
        {result}
      </output>
    </>
  );
}
