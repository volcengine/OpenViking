import { TabList } from '../../shared/primitives/tabs/tab-list.js';
import type { FilePreviewLevel } from './types.js';

export function FilePreviewLevelTabs({
  id,
  levels,
  activeKey,
  disabled,
  onSelect,
  label,
}: {
  id: string;
  levels?: readonly FilePreviewLevel[];
  activeKey?: string;
  disabled: boolean;
  label: string;
  onSelect: (key: string) => void;
}) {
  if (!levels?.length) return null;
  return (
    <TabList
      id={id}
      label={label}
      className="ov-file-preview__levels ov-file-preview__levels--file"
      activeKey={activeKey}
      items={levels.map(({ key, label, disabled: inactive }) => ({
        key,
        label,
        disabled: disabled || inactive,
      }))}
      onChange={(key) => {
        if (key !== activeKey) onSelect(key);
      }}
    />
  );
}
