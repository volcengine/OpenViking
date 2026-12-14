import { useState } from 'react';
import { VikingBotComposer } from '@openviking/react/components/viking-bot';
import type { VikingBotAttachment } from '@openviking/react/components/viking-bot';
import '@openviking/react/components/viking-bot/style.css';

export default function VikingBotAttachmentLimit() {
  const [value, setValue] = useState('');
  const [attachments, setAttachments] = useState<VikingBotAttachment[]>([]);

  return (
    <div>
      <VikingBotComposer
        value={value}
        onChange={setValue}
        attachments={attachments}
        onAddFiles={(files) =>
          setAttachments((items) => [
            ...items,
            ...files.map((file) => ({
              key: crypto.randomUUID(),
              name: file.name,
              status: 'ready' as const,
            })),
          ])
        }
        onRemoveAttachment={({ key }) =>
          setAttachments((items) => items.filter((item) => item.key !== key))
        }
        onSend={() => {
          setValue('');
          setAttachments([]);
        }}
      />
      <p role="status">{attachments.length} / 10</p>
    </div>
  );
}
