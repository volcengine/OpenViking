import { useMemo } from 'react';
import { FileTreeFileTypeIcon, FileTreeFolderIcon } from './file-tree-icons.js';
import type { FileTreeSlots } from './types.js';
import type { FileTreeRowContext } from './file-tree-row-context.js';

const suppressTooltip = () => null;

export function rowSlots(
  slots?: FileTreeSlots,
): Pick<
  FileTreeRowContext,
  | 'renderRowLeading'
  | 'renderRowTrailing'
  | 'renderRowIcon'
  | 'renderDirectoryIcon'
  | 'renderRowTooltip'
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
        ? suppressTooltip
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
  };
}

export function useRowSlots(slots?: FileTreeSlots) {
  const { rowLeading, rowTrailing, rowTooltip, fileIcon, directoryIcon } =
    slots ?? {};
  return useMemo(
    () =>
      rowSlots({
        rowLeading,
        rowTrailing,
        rowTooltip,
        fileIcon,
        directoryIcon,
      }),
    [rowLeading, rowTrailing, rowTooltip, fileIcon, directoryIcon],
  );
}
