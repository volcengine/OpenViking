import {
  WikiDashboard,
  type WikiDashboardProps,
} from '../../components/wiki-dashboard/index.js';
import { useContext } from 'react';
import { FilePreviewEditContext } from '../../components/file-preview/file-preview-edit-context.js';
import { WikiEditIcon } from '../../icons/index.js';
import type { OvRequestOptions } from '../../client/types.js';
import { useWikiDashboard } from './use-wiki-dashboard.js';
import type { WikiDashboardResult } from './use-wiki-dashboard.js';
import type { DashboardQuery } from './use-dashboard-query.js';
import { isEditableText } from './preview-policy.js';

type Props = Pick<
  WikiDashboardProps,
  'locale' | 'labels' | 'className' | 'style'
> & {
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
        onOpenUri={onOpenUri && (() => onOpenUri(uri))}
        onEditConflict={
          editConflict && (({ matchText }) => editConflict(matchText))
        }
      />
    );
  return (
    <WikiDashboard
      {...common}
      key={uri}
      kind="directory"
      data={query.data?.kind === 'directory' ? query.data.data : undefined}
      onOpenUri={onOpenUri}
      onOpenDashboard={onOpenDashboard}
      defineActions={
        repairFile &&
        ((file) =>
          isEditableText(file)
            ? [
                {
                  key: 'repair',
                  icon: <WikiEditIcon width={14} height={14} />,
                  tooltip: `${props.locale === 'zh-CN' ? '修复' : 'Repair'}: ${file.split('/').pop()}`,
                  onClick: () => repairFile(file),
                },
              ]
            : [])
      }
    />
  );
}
