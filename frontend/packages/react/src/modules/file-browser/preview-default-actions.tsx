import { markPreviewAction } from '../../shared/analytics/preview-actions.js';
import type { FilePreviewAction } from '../../components/file-preview/index.js';
import type { FileBrowserPreviewActions } from './preview-types.js';
import type { ResolvedLabels } from './file-browser-labels.js';
import type { previewPolicy } from './preview-policy.js';
import {
  DeleteIcon,
  DownloadIcon,
  EditIcon,
  ExportIcon,
  HistoryIcon,
  ImportIcon,
} from '../../icons/index.js';

export function defaultPreviewActions({
  policy,
  options,
  text,
  canDelete,
  show,
  deleteFile,
  download,
}: {
  policy: ReturnType<typeof previewPolicy>;
  options?: FileBrowserPreviewActions;
  text: ResolvedLabels;
  canDelete: boolean;
  show: (kind: 'history' | 'importPack' | 'configure') => void;
  deleteFile: () => void;
  download: (pack: boolean) => Promise<unknown>;
}) {
  const contentActions: FilePreviewAction[] = [];
  const packActions: FilePreviewAction[] = [];
  const destructiveActions: FilePreviewAction[] = [];
  if (policy.download && !options?.excludedActions?.includes('download'))
    contentActions.push(
      markPreviewAction(
        {
          key: 'download',
          label: text.download,
          icon: <DownloadIcon />,
          onClick: () => download(false),
        },
        'download',
      ),
    );
  if (policy.history && !options?.excludedActions?.includes('history'))
    contentActions.push({
      key: 'history',
      pinned: policy.fileHistory,
      label: text.history,
      icon: <HistoryIcon width={16} height={16} />,
      className: 'ov-file-browser__preview-action--history',
      onClick: () => show('history'),
    });
  if (policy.configure && !options?.excludedActions?.includes('configure'))
    contentActions.push({
      key: 'configure',
      label: text.workflow.configure,
      icon: <EditIcon />,
      onClick: () => show('configure'),
    });
  if (policy.importPack && !options?.excludedActions?.includes('importPack'))
    packActions.push({
      key: 'importPack',
      label: text.importPack,
      icon: <ImportIcon />,
      onClick: () => show('importPack'),
    });
  if (policy.exportPack && !options?.excludedActions?.includes('exportPack'))
    packActions.push({
      key: 'exportPack',
      label: text.exportPack,
      icon: <ExportIcon />,
      onClick: () => download(true),
    });
  if (canDelete && !options?.excludedActions?.includes('delete'))
    destructiveActions.push({
      key: 'delete',
      label: text.deleteFile,
      icon: <DeleteIcon />,
      className: 'ov-file-browser__preview-action--danger',
      onClick: deleteFile,
    });
  return [contentActions, packActions, destructiveActions];
}
