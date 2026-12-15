import { Select } from '@arco-design/web-react';

import { useMemo, useState } from 'react';
import { useLang } from '@rspress/core/runtime';
import { OpenVikingProvider } from '@openviking/react/client';
import { Console } from '@openviking/react/modules/console';
import '@openviking/react/modules/console/style.css';
import { botDemoService } from '#bot-demo-service';
import { consoleTransport } from '#console-transport';

const transport = consoleTransport();

export default function ConsoleChat() {
  const [edition, setEdition] = useState<'native' | 'commercial'>('native');
  const service = useMemo(() => botDemoService(edition), [edition]);
  const zh = useLang() === 'zh';
  return (
    <>
      <div className="ov-demo-field">
        {zh ? '模拟服务：' : 'Simulated service: '}
        <Select
          aria-label={zh ? '模拟服务' : 'Simulated service'}
          style={{ width: 180, maxWidth: '100%' }}
          value={edition}
          onChange={(value: unknown) => {
            if (value === 'commercial' || value === 'native') setEdition(value);
          }}
        >
          <Select.Option value="native">
            {zh ? '开源协议（中断与追问）' : 'Native (interrupt and follow-up)'}
          </Select.Option>
          <Select.Option value="commercial">
            {zh
              ? '火山协议（不提供这两项能力）'
              : 'Commercial (neither capability)'}
          </Select.Option>
        </Select>
      </div>
      <OpenVikingProvider fetch={transport}>
        <div style={{ height: 660 }}>
          <Console
            locale={zh ? 'zh-CN' : 'en-US'}
            scopeKey={edition}
            chatOptions={{ service }}
          />
        </div>
      </OpenVikingProvider>
    </>
  );
}
