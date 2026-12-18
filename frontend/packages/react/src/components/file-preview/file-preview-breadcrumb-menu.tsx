import {
  Dropdown,
  DropdownItem,
} from '../../shared/primitives/dropdown/index.js';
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
  return (
    <Dropdown
      className="ov-file-preview__breadcrumb-menu-surface"
      menuClassName="ov-file-preview__breadcrumb-menu"
      alignment="center"
      triggerMode="hover"
      trigger={
        <button
          type="button"
          className="ov-file-preview__breadcrumb-more"
          aria-label={label}
        >
          <MoreIcon width={14} height={14} aria-hidden="true" />
        </button>
      }
    >
      {items.map((segment) => (
        <DropdownItem
          key={segment.uri}
          disabled={!onOpen || disabled}
          onClick={() => onOpen?.(segment.uri)}
        >
          <span title={segment.label}>{segment.label}/</span>
        </DropdownItem>
      ))}
    </Dropdown>
  );
}
