import { Select, Space, Typography } from '@arco-design/web-react';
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
  const label = zh ? '应用语言' : 'App language';

  return (
    <OpenVikingProvider fetch={transport}>
      <Space align="center" size={12} style={{ marginBottom: 16 }}>
        <Typography.Text>{label}</Typography.Text>
        <Select
          aria-label={label}
          style={{ width: 150 }}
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
      </Space>
      <div style={{ height: 860 }}>
        <Console
          defaultMode="command"
          slots={{
            commandHelp: <FileTree rows={[]} style={{ height: 240 }} />,
          }}
        />
      </div>
    </OpenVikingProvider>
  );
}
