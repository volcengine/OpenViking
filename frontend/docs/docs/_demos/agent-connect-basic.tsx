import { Checkbox } from '@arco-design/web-react';
import { getI18n } from '@openviking/react/i18n';

import { useState } from 'react';
import { AgentConnect } from '@openviking/react/components/agent-connect';
import '@openviking/react/components/agent-connect/style.css';

export default function AgentConnectBasic() {
  const locale = getI18n().language?.startsWith('zh') ? 'zh-CN' : 'en-US';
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
