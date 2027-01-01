import { Select, Slider, Space, Typography } from '@arco-design/web-react';
import { getI18n } from '@openviking/react/i18n';
import {
  MiddleEllipsisPath,
  type MiddleEllipsisPathTooltipOptions,
} from '@openviking/react/components/middle-ellipsis-path';
import '@openviking/react/components/middle-ellipsis-path/style.css';
import { useState } from 'react';

const SAMPLE_PATHS = [
  'viking://resources/platform/guides/2026/release-checklist.md',
  'viking://user/alice/memories/experiences/file-tree-performance.md',
];

type TooltipMode = 'default' | 'right' | 'custom' | 'off';

export default function MiddleEllipsisPathBasic() {
  const zh = getI18n().language?.startsWith('zh');
  const [width, setWidth] = useState(240);
  const [tooltipMode, setTooltipMode] = useState<TooltipMode>('default');

  const resolveTooltip = (
    uri: string,
  ): boolean | MiddleEllipsisPathTooltipOptions => {
    if (tooltipMode === 'off') return false;
    if (tooltipMode === 'right') return { position: 'right' };
    if (tooltipMode === 'custom') {
      return {
        content: zh ? `完整路径：${uri}` : `Full URI: ${uri}`,
        position: 'top',
      };
    }
    return true;
  };

  return (
    <Space direction="vertical" size={16} style={{ width: '100%' }}>
      <Space wrap align="center" size={16}>
        <Space align="center" size={8}>
          <Typography.Text>{zh ? '容器宽度' : 'Width'}</Typography.Text>
          <Slider
            style={{ width: 160 }}
            min={140}
            max={480}
            step={10}
            value={width}
            onChange={(value) => {
              if (typeof value === 'number') setWidth(value);
            }}
          />
          <Typography.Text type="secondary">{width}px</Typography.Text>
        </Space>
        <Space align="center" size={8}>
          <Typography.Text>{zh ? '气泡提示' : 'Tooltip'}</Typography.Text>
          <Select
            aria-label={zh ? '气泡提示' : 'Tooltip'}
            style={{ width: 148 }}
            value={tooltipMode}
            onChange={(value) => setTooltipMode(value as TooltipMode)}
          >
            <Select.Option value="default">
              {zh ? '默认（上方）' : 'Default (top)'}
            </Select.Option>
            <Select.Option value="right">
              {zh ? '右侧显示' : 'Right'}
            </Select.Option>
            <Select.Option value="custom">
              {zh ? '自定义文案' : 'Custom content'}
            </Select.Option>
            <Select.Option value="off">
              {zh ? '关闭 (false)' : 'Disabled (false)'}
            </Select.Option>
          </Select>
        </Space>
      </Space>

      <Space direction="vertical" size={10}>
        {SAMPLE_PATHS.map((uri) => (
          <div
            key={uri}
            style={{
              width,
              maxWidth: '100%',
              padding: '8px 12px',
              borderRadius: 6,
              border: '1px solid var(--color-border-2)',
              background: 'var(--color-bg-2)',
            }}
          >
            <MiddleEllipsisPath
              text={uri}
              focusable
              tooltip={resolveTooltip(uri)}
            />
          </div>
        ))}
      </Space>
    </Space>
  );
}
