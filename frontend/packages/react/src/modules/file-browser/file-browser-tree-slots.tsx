import { createContext, useContext } from 'react';

import { displayNameFromUri } from '../../shared/directory-tree/rows.js';
import type {
  FileTreeDirectoryIconSlotProps,
  FileTreeIconSlotProps,
  FileTreeRowSlotProps,
  FileTreeSlots,
} from '../../components/file-tree/index.js';
import { WikiBookIcon } from '../../icons/index.js';
import { DashboardIndicator } from './dashboard-indicator.js';
import type { FileBrowserDashboard } from './dashboard-model.js';
import { fileTypeIcon } from './fs-icon.js';
import type { FileBrowserDashboardLabels } from './types.js';

export interface FileBrowserTreeSlotsContextValue {
  dashboards: ReadonlyMap<string, FileBrowserDashboard>;
  dashboardLabels?: FileBrowserDashboardLabels;
  openDashboard: (uri: string) => void;
}

export const FileBrowserTreeSlotsContext =
  createContext<FileBrowserTreeSlotsContextValue | null>(null);

function FileBrowserDirectoryIcon({
  row,
  children,
}: FileTreeDirectoryIconSlotProps) {
  const ctx = useContext(FileBrowserTreeSlotsContext);
  const dashboard = ctx?.dashboards.get(row.uri);
  return dashboard?.kind === 'wiki' && dashboard.isRoot ? (
    <WikiBookIcon width={14} height={14} />
  ) : (
    children
  );
}

function FileBrowserFileIcon({ row }: FileTreeIconSlotProps) {
  return fileTypeIcon(displayNameFromUri(row.uri));
}

function FileBrowserRowTrailing({ row }: FileTreeRowSlotProps) {
  const ctx = useContext(FileBrowserTreeSlotsContext);
  const dashboard = ctx?.dashboards.get(row.uri);
  return dashboard && ctx ? (
    <DashboardIndicator
      dashboard={dashboard}
      labels={ctx.dashboardLabels}
      onOpen={ctx.openDashboard}
    />
  ) : null;
}

export const FILE_BROWSER_TREE_SLOTS: FileTreeSlots = {
  directoryIcon: FileBrowserDirectoryIcon,
  fileIcon: FileBrowserFileIcon,
  rowTrailing: FileBrowserRowTrailing,
};
