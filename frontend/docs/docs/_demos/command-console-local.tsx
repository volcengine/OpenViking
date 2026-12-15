import { useState } from 'react';
import { getI18n } from '@openviking/react/i18n';
import {
  CommandConsole,
  type CommandConsoleRecord,
} from '@openviking/react/components/command-console';
import '@openviking/react/components/command-console/style.css';

export default function CommandConsoleLocal() {
  const [records, setRecords] = useState<CommandConsoleRecord[]>([
    {
      id: '0',
      command: 'ov ls viking://resources/notes',
      status: 'success',
      content: {
        variant: 'text',
        text: 'README.md     release-plan.md     metrics.csv',
      },
    },
  ]);
  return (
    <div style={{ height: 320 }}>
      <CommandConsole
        records={records}
        onSubmit={(command) => {
          setRecords((list) => [
            ...list,
            {
              id: String(list.length),
              command,
              status: 'success',
              content: {
                variant: 'text',
                text: getI18n().language?.startsWith('zh')
                  ? '已在本地记录命令，未发送请求。'
                  : 'Command recorded locally. No request was sent.',
              },
            },
          ]);
        }}
      />
    </div>
  );
}
