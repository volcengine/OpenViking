import { Select } from '@arco-design/web-react';
import { useId } from 'react';
import { useLang } from '@rspress/core/runtime';
import { getI18n } from '@openviking/react/i18n';
import { OpenVikingProvider } from '@openviking/react/client';
import { Console } from '@openviking/react/modules/console';
import { FileTree } from '@openviking/react/components/file-tree';
import '@openviking/react/modules/console/style.css';
import '@openviking/react/components/file-tree/style.css';
import { consoleTransport } from '#console-transport';

const transport = consoleTransport();

export default function SharedLanguage() {
  const zh = useLang() === 'zh';
  const id = useId();

  return (
    <OpenVikingProvider fetch={transport}>
      <label htmlFor={id}>{zh ? '组件语言' : 'Component language'}</label>
      <Select
        id={id}
        style={{ width: 150, margin: '0 0 16px 12px' }}
        defaultValue={zh ? 'zh' : 'en'}
        onChange={(value: unknown) => {
          if (value === 'zh' || value === 'en') {
            void getI18n().changeLanguage(value);
          }
        }}
      >
        <Select.Option value="zh">简体中文</Select.Option>
        <Select.Option value="en">English</Select.Option>
      </Select>
      <div style={{ height: 460 }}>
        <Console
          defaultMode="command"
          slots={{ commandHelp: <FileTree rows={[]} style={{ height: 72 }} /> }}
        />
      </div>
    </OpenVikingProvider>
  );
}
