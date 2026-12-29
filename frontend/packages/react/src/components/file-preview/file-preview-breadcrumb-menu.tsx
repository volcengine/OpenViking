import { Dropdown, Menu } from '@arco-design/web-react';
import MoreIcon from '../../../../icons/svg/file-preview/more.svg?react';

export interface FilePreviewHiddenPathMenuSlotProps {
  items: readonly { uri: string; label: string }[];
  label: string;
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
}: FilePreviewHiddenPathMenuSlotProps) {
  const droplist = (
    <Menu
      role="menu"
      className="ov-file-preview__breadcrumb-menu"
      onClickMenuItem={(key) => onOpen?.(key)}
    >
      {items.map((segment) => (
        <Menu.Item
          key={segment.uri}
          role="menuitem"
          disabled={!onOpen || disabled}
        >
          <span title={segment.label}>{segment.label}/</span>
        </Menu.Item>
      ))}
    </Menu>
  );
  return (
    <Dropdown
      droplist={droplist}
      trigger="hover"
      position="bottom"
      unmountOnExit
      triggerProps={{
        escToClose: true,
        className: 'ov-file-preview__breadcrumb-menu-surface',
      }}
    >
      <button
        type="button"
        className="ov-file-preview__breadcrumb-more"
        aria-label={label}
        aria-haspopup="menu"
      >
        <MoreIcon width={14} height={14} aria-hidden="true" />
      </button>
    </Dropdown>
  );
}
