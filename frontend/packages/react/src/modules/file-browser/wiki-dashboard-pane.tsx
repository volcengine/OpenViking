import {
  WikiDashboard,
  type WikiDashboardProps,
} from './wiki-dashboard/index.js';
import type { FileBrowserWikiConflicts } from './wiki-dashboard/host.js';
import { useContext } from 'react';
import { FilePreviewEditContext } from '../../components/file-preview/file-preview-edit-context.js';
import type { OvRequestOptions } from '../../client/types.js';
import { useWikiDashboard } from './use-wiki-dashboard.js';
import type { WikiDashboardResult } from './use-wiki-dashboard.js';
import type { DashboardQuery } from '../../shared/dashboard/use-dashboard-query.js';

type Props = Pick<WikiDashboardProps, 'labels' | 'className' | 'style'> & {
  uri: string;
  kind: 'directory' | 'file';
  onOpenUri?: (uri: string) => void;
  onOpenDashboard?: (uri: string) => void;
  requestOptions?: OvRequestOptions;
  refreshGeneration?: number;
};
export function WikiDashboardPane({
  requestOptions,
  refreshGeneration,
  ...props
}: Props) {
  const query = useWikiDashboard({
    uri: props.uri,
    requestOptions,
    refreshGeneration,
  });
  return <WikiDashboardView {...props} query={query} />;
}

/** Shares the query owned by FileBrowser with its tab badge. */
export function WikiDashboardView({
  uri,
  kind,
  onOpenUri,
  onOpenDashboard,
  query,
  ...props
}: Omit<Props, 'requestOptions' | 'refreshGeneration'> & {
  query: DashboardQuery<WikiDashboardResult>;
}) {
  const { editFile: editConflict, repairFile } =
    useContext(FilePreviewEditContext) ?? {};
  const common = {
    ...props,
    loading: query.loading,
    error: query.error,
    onRetry: query.retry,
  };
  if ((query.data?.kind ?? kind) === 'file')
    return (
      <WikiDashboard
        {...common}
        key={uri}
        kind="file"
        data={query.data?.kind === 'file' ? query.data.data : undefined}
        onOpenFile={onOpenUri && (() => onOpenUri(uri))}
        onEditConflict={
          editConflict &&
          ((record) =>
            editConflict(
              record.matchText,
              record,
              query.data?.kind === 'file'
                ? query.data.snapshotContent
                : undefined,
            ))
        }
      />
    );
  return (
    <WikiDashboard
      {...common}
      key={uri}
      kind="directory"
      data={query.data?.kind === 'directory' ? query.data.data : undefined}
      onOpenDashboard={onOpenDashboard ?? onOpenUri}
      onRepairFile={repairFile}
    />
  );
}

export function createWikiView(uri: string, input: FileBrowserWikiConflicts) {
  const { loading, error, onRetry } = input;
  if (input.kind === 'directory') {
    const { files, conflictFileCount, limited, onOpenDashboard, onRepairFile } =
      input;
    return (
      <WikiDashboard
        kind="directory"
        data={{ files, conflictFileCount, limited }}
        {...{ loading, error, onRetry, onOpenDashboard, onRepairFile }}
      />
    );
  }
  const { conflicts, disabledReason, onEditConflict, renderItem } = input;
  return (
    <WikiDashboard
      kind="file"
      data={conflicts === undefined ? undefined : { conflicts, path: uri }}
      {...{ loading, error, onRetry, onEditConflict }}
      labels={
        onEditConflict === null && disabledReason
          ? { editConflict: () => disabledReason }
          : undefined
      }
      slots={{ conflictDetails: ({ conflict }) => renderItem(conflict) }}
    />
  );
}
