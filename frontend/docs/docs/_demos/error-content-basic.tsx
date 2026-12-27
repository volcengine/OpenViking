import {
  Button,
  Radio,
  Space,
  Switch,
  Typography,
} from '@arco-design/web-react';
import { getI18n } from '@openviking/react/i18n';
import {
  ErrorContent,
  type ErrorContentSize,
} from '@openviking/react/components/error-content';
import '@openviking/react/components/error-content/style.css';
import { useState } from 'react';

const SIZES: readonly ErrorContentSize[] = [
  'default',
  'compact',
  'inline',
  'inline-card',
];

export default function ErrorContentBasic() {
  const zh = getI18n().language?.startsWith('zh');
  const [size, setSize] = useState<ErrorContentSize>('compact');
  const [showDetails, setShowDetails] = useState(true);
  const [retries, setRetries] = useState(0);

  return (
    <Space direction="vertical" size={16} style={{ width: '100%' }}>
      <Space wrap align="center" size={16}>
        <Radio.Group
          type="button"
          value={size}
          onChange={(value) => setSize(value as ErrorContentSize)}
        >
          {SIZES.map((item) => (
            <Radio key={item} value={item}>
              {item}
            </Radio>
          ))}
        </Radio.Group>
        <Space align="center" size={8}>
          <Typography.Text>
            {zh ? '附带技术详情' : 'Include details'}
          </Typography.Text>
          <Switch checked={showDetails} onChange={setShowDetails} />
        </Space>
      </Space>

      <div
        style={{
          padding: 16,
          borderRadius: 8,
          border: '1px solid var(--color-border-2)',
          background: 'var(--color-bg-2)',
        }}
      >
        <ErrorContent
          size={size}
          title={zh ? '加载目录失败' : 'Failed to load directory'}
          description={
            zh
              ? '无法读取当前目录内容，请稍后重试。'
              : 'Unable to read this directory. Please try again.'
          }
          details={
            showDetails
              ? 'HTTP 503 Service Unavailable\ncode: UPSTREAM_TIMEOUT\nrequestId: req_demo_9f2a1c'
              : undefined
          }
          actions={
            <Button
              type="primary"
              size="small"
              onClick={() => setRetries((count) => count + 1)}
            >
              {zh ? '重试' : 'Retry'}
            </Button>
          }
        />
      </div>

      {retries > 0 ? (
        <Typography.Text type="secondary">
          {zh
            ? `已触发重试 ${retries} 次`
            : `Retry triggered ${retries} time(s)`}
        </Typography.Text>
      ) : null}
    </Space>
  );
}
