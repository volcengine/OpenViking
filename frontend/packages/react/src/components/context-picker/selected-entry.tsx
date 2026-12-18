import { ResourceLink } from '../../shared/resource-link/resource-link.js';
import { FolderIcon } from '../../icons/index.js';
import { renderFileTypeIcon } from '../../shared/file-type-icon.js';
import { MiddleEllipsisPath } from '../middle-ellipsis-path/index.js';
import { Tooltip } from '../../shared/primitives/tooltip/tooltip.js';
import type { ContextPickerEntry } from './types.js';
export function SelectedEntry({
  entry,
  blocked,
  onOpenEntry,
}: {
  entry: ContextPickerEntry;
  blocked: boolean;
  onOpenEntry?: (entry: ContextPickerEntry) => void;
}) {
  return (
    <span className="ov-context-picker__selected-entry">
      {entry.type === 'directory' ? (
        <FolderIcon width={14} height={14} />
      ) : (
        renderFileTypeIcon(entry.name || (entry.uri.split('/').pop() ?? ''), {
          size: 14,
        })
      )}
      {onOpenEntry ? (
        <Tooltip delay={0} content={entry.uri}>
          <ResourceLink
            aria-label={entry.uri}
            uri={entry.uri}
            disabled={blocked}
            onOpenUri={() => onOpenEntry?.(entry)}
          >
            <MiddleEllipsisPath
              collapseFromEnd
              text={entry.uri}
              tooltipDisabled
              focusable={false}
            />
          </ResourceLink>
        </Tooltip>
      ) : (
        <MiddleEllipsisPath collapseFromEnd text={entry.uri} focusable />
      )}
    </span>
  );
}
