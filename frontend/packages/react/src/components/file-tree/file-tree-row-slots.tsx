import { FileTreeFileTypeIcon, FileTreeFolderIcon } from './file-tree-icons.js';
import type { FileTreeSlots } from './types.js';
import type { FileTreeRowContext } from './file-tree-row-context.js';

export function rowSlots(
  slots?: FileTreeSlots,
): Pick<
  FileTreeRowContext,
  | 'renderRowLeading'
  | 'renderRowTrailing'
  | 'renderRowIcon'
  | 'renderDirectoryIcon'
  | 'renderRowTooltip'
  | 'renderSpinner'
> {
  const {
    rowLeading: Leading,
    rowTrailing: Trailing,
    rowTooltip: resolveTooltip,
    fileIcon: FileIcon,
    directoryIcon: DirectoryIcon,
  } = slots ?? {};
  return {
    renderRowLeading: Leading && ((row) => <Leading row={row} />),
    renderRowTrailing: Trailing && ((row) => <Trailing row={row} />),
    renderRowTooltip:
      resolveTooltip === null
        ? () => null
        : resolveTooltip && ((row) => resolveTooltip({ row })),
    renderRowIcon:
      FileIcon &&
      ((row) => (
        <FileIcon row={row}>
          <FileTreeFileTypeIcon name={row.name} />
        </FileIcon>
      )),
    renderDirectoryIcon:
      DirectoryIcon &&
      ((row, expanded) => (
        <DirectoryIcon row={row} expanded={expanded}>
          <FileTreeFolderIcon open={expanded} />
        </DirectoryIcon>
      )),
    renderSpinner: slots?.spinner ? () => slots.spinner : undefined,
  };
}
