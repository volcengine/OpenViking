import { Tabs } from '@arco-design/web-react';
import { cloneElement, isValidElement } from 'react';
import type { ReactElement } from 'react';
import { tabDomId } from './use-file-preview-ids.js';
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
    <Tabs
      type="line"
      headerPadding={false}
      activeTab={activeKey ?? ''}
      className="ov-file-preview__levels ov-file-preview__levels--file"
      aria-label={label}
      renderTabTitle={(node, info) =>
        isValidElement(node)
          ? cloneElement(node as ReactElement<{ id?: string }>, {
              id: tabDomId(id, String(info.key)),
            })
          : node
      }
      onChange={(key) => {
        if (key !== activeKey) onSelect(key);
      }}
    >
      {levels.map(({ key, label: itemLabel, disabled: inactive }) => (
        <Tabs.TabPane
          key={key}
          title={itemLabel}
          disabled={disabled || inactive}
        />
      ))}
    </Tabs>
  );
}
