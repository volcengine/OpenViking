import { useState } from 'react';
import { useLang } from '@rspress/core/runtime';
import { CommandConsole } from '@openviking/react/components/command-console';
import '@openviking/react/components/command-console/style.css';
import { createCommandConsoleRecords } from '#command-console-records';
import { createCommandConsoleDemoRecord } from '#command-console-demo-result';
import { createCommandConsoleCommands } from '#command-console-commands';

function CommandConsoleDemo({ locale }: { locale: 'en-US' | 'zh-CN' }) {
  const isChinese = locale === 'zh-CN';
  const [records, setRecords] = useState(() =>
    createCommandConsoleRecords(isChinese),
  );
  const [value, setValue] = useState('');
  const [opened, setOpened] = useState('');
  return (
    <>
      <div style={{ height: 2560 }}>
        <CommandConsole
          records={records}
          value={value}
          busy={records.some((record) => record.status === 'pending')}
          commands={createCommandConsoleCommands(locale)}
          onChange={setValue}
          onSubmit={(command) => {
            const createdAtMs = Date.now();
            const pendingId = `pending-${records.length}`;
            setRecords((current) => [
              ...current,
              { id: pendingId, command, status: 'pending', createdAtMs },
            ]);
            setValue('');
            window.setTimeout(() => {
              setRecords((current) =>
                current.map((record) =>
                  record.id !== pendingId
                    ? record
                    : {
                        ...createCommandConsoleDemoRecord(command, locale),
                        id: pendingId,
                        createdAtMs: record.createdAtMs,
                      },
                ),
              );
            }, 900);
          }}
          onOpenUri={setOpened}
        />
      </div>
      {opened && (
        <output>
          {isChinese ? '打开资源' : 'Open resource'} · {opened}
        </output>
      )}
    </>
  );
}

export default function CommandConsoleBasic() {
  const locale = useLang() === 'zh' ? 'zh-CN' : 'en-US';
  return <CommandConsoleDemo key={locale} locale={locale} />;
}
