import { Tabs } from '@arco-design/web-react';
import type { FilePreviewLevel } from './types.js';

export function FilePreviewLevelTabs({
  levels,
  activeKey,
  disabled,
  onSelect,
}: {
  levels?: readonly FilePreviewLevel[];
  activeKey?: string;
  disabled: boolean;
  onSelect: (key: string) => void;
}) {
  if (!levels?.length) return null;
  const prefix = 'level:';
  return (
    <Tabs
      className="ov-file-preview__levels ov-file-preview__levels--file"
      activeTab={activeKey === undefined ? '' : `${prefix}${activeKey}`}
      onChange={(key) => onSelect(key.slice(prefix.length))}
    >
      {levels.map((level) => (
        <Tabs.TabPane
          key={`${prefix}${level.key}`}
          title={level.label}
          disabled={disabled || level.disabled}
        />
      ))}
    </Tabs>
  );
}
