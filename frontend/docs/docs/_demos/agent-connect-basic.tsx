import { Checkbox } from '@arco-design/web-react';
import { useLang } from '@rspress/core/runtime';

import { useState } from 'react';
import { AgentConnect } from '@openviking/react/components/agent-connect';
import '@openviking/react/components/agent-connect/style.css';

export default function AgentConnectBasic() {
  const locale = useLang() === 'zh' ? 'zh-CN' : 'en-US';
  const [enterprise, setIsEnterprise] = useState(false);
  return (
    <div className="ov-demo-stack">
      <Checkbox checked={enterprise} onChange={setIsEnterprise}>
        {locale === 'zh-CN' ? '企业版数据库' : 'Enterprise database'}
      </Checkbox>
      <AgentConnect apiKey="demo-api-key" enterprise={enterprise} />
    </div>
  );
}
