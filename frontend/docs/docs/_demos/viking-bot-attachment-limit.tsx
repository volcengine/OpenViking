import { useState, useRef } from 'react';
import { VikingBotComposer } from '@openviking/react/components/viking-bot';
import type { VikingBotAttachment } from '@openviking/react/components/viking-bot';
import '@openviking/react/components/viking-bot/style.css';

export default function VikingBotAttachmentLimit() {
  const sequence = useRef(0);
  const [value, setValue] = useState('');
  const [attachments, setAttachments] = useState<VikingBotAttachment[]>([]);

  return (
    <div>
      <VikingBotComposer
        value={value}
        onChange={setValue}
        files={{
          items: attachments,
          onAddFiles: (files) =>
            setAttachments((items) => [
              ...items,
              ...files.map((file) => ({
                key: String(++sequence.current),
                name: file.name,
                status: 'ready' as const,
              })),
            ]),
          onRemove: ({ key }) =>
            setAttachments((items) => items.filter((item) => item.key !== key)),
        }}
        onSend={() => {
          setValue('');
          setAttachments([]);
        }}
      />
      <p role="status">{attachments.length} / 10</p>
    </div>
  );
}
