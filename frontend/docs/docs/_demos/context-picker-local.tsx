import { Button } from '@arco-design/web-react';
import { useLang } from '@rspress/core/runtime';
import { useState } from 'react';
import {
  ContextPicker,
  type ContextPickerEntry,
} from '@openviking/react/components/context-picker';
import { toFileTreeRows } from '@openviking/react/components/file-tree';
import '@openviking/react/components/context-picker/style.css';

const rows = toFileTreeRows([
  { uri: 'viking://resources/notes', children: [] },
  { uri: 'viking://resources/archive', children: [] },
]);

export default function ContextPickerLocal() {
  const zh = useLang() === 'zh';
  const [open, setOpen] = useState(false);
  const [saved, setSaved] = useState<readonly ContextPickerEntry[]>([]);
  return (
    <>
      <Button onClick={() => setOpen(true)}>
        {zh ? '选择目录' : 'Choose a directory'}
      </Button>
      <p role="status">
        {saved[0]?.name ?? (zh ? '尚未选择' : 'Nothing selected')}
      </p>
      <ContextPicker
        rows={rows}
        open={open}
        defaultValue={saved}
        onCancel={() => setOpen(false)}
        onConfirm={(entries) => {
          setSaved(entries);
          setOpen(false);
        }}
      />
    </>
  );
}
