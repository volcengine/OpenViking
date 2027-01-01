import { ChevronRightIcon, FolderIcon } from '../../../icons/index.js';

export function DirectoryTriggerText({
  uri,
  placeholder,
}: {
  uri: string;
  placeholder: string;
}) {
  return (
    <span className="ov-viking-bot__directory-trigger-content">
      <FolderIcon width={14} height={14} aria-hidden="true" />
      <span title={uri}>{uri || placeholder}</span>
      <ChevronRightIcon width={18} height={18} aria-hidden="true" />
    </span>
  );
}
