import { useLang } from '@rspress/core/runtime';
import { useState } from 'react';
import { VikingBotInteraction } from '@openviking/react/components/viking-bot/interaction';
import { useDirectoryPickerDemo } from '#directory-picker-demo';
import '@openviking/react/components/viking-bot/interaction/style.css';

export default function VikingBotCustomDirectory() {
  const isZh = useLang() === 'zh';
  const data = useDirectoryPickerDemo('target', isZh);
  const [answer, setAnswer] = useState('');
  return (
    <>
      <VikingBotInteraction
        request={{
          kind: 'choice',
          question: isZh
            ? 'Wiki 保存目录位置？'
            : 'Where should the wiki be saved?',
          options: [
            {
              value: 'viking://resources/compiled',
              label: 'viking://resources/compiled',
            },
          ],
          customOption: {
            directoryPicker: data,
          },
        }}
        labels={{ other: isZh ? '自定义目录位置' : 'Custom directory' }}
        onSubmit={(next) => setAnswer(String(next.value))}
      />
      {answer ? (
        <output style={{ overflowWrap: 'anywhere' }}>{answer}</output>
      ) : null}
    </>
  );
}
