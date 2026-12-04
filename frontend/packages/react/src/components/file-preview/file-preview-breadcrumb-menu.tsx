import { Dropdown, Menu } from '@arco-design/web-react';

import MoreIcon from '../../../../icons/svg/file-preview/more.svg?react';

export interface FilePreviewBreadcrumbMenuProps {
  label: string;
  items: readonly { uri: string; label: string }[];
  disabled?: boolean;
  onOpen?: (uri: string) => void;
}

/**
 * Collapsed parent navigation shares command-menu keyboard and focus behavior.
 */
export function FilePreviewBreadcrumbMenu({
  label,
  items,
  disabled,
  onOpen,
}: FilePreviewBreadcrumbMenuProps) {
  return (
    <Dropdown
      position="bottom"
      triggerProps={{
        className: 'ov-file-preview__breadcrumb-menu-surface',
        escToClose: true,
      }}
      trigger={['hover', 'click']}
      droplist={
        <Menu className="ov-file-preview__breadcrumb-menu">
          {items.map((segment) => (
            <Menu.Item
              key={segment.uri}
              disabled={!onOpen || disabled}
              onClick={() => onOpen?.(segment.uri)}
            >
              <span title={segment.label}>{segment.label}/</span>
            </Menu.Item>
          ))}
        </Menu>
      }
    >
      <button
        type="button"
        className="ov-file-preview__breadcrumb-more"
        aria-label={label}
      >
        <MoreIcon width={14} height={14} aria-hidden="true" />
      </button>
    </Dropdown>
  );
}
