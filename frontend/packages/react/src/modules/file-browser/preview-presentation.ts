import type {
  FilePreviewDirectoryTab,
  FilePreviewTab,
} from '../../components/file-preview/index.js';
import { toDirectoryTab, type DirectorySummary } from './fs-model.js';
import { loadingTab } from './fs-preview-loading-tab.js';
import type { UseFsPreviewOptions } from './preview-types.js';

export function previewPresentation({
  switching,
  uri,
  treeType,
  directory,
  labels,
  openParent,
  activeLevelKey,
  onActiveLevelChange,
  tabs,
}: Pick<UseFsPreviewOptions, 'openParent' | 'onActiveLevelChange'> & {
  switching: boolean;
  uri: string | null;
  treeType: NonNullable<UseFsPreviewOptions['resourceType']>;
  directory: {
    uri: string;
    summary: DirectorySummary;
    resolveImage: FilePreviewDirectoryTab['resolveImage'];
  } | null;
  labels: NonNullable<UseFsPreviewOptions['labels']>;
  activeLevelKey: string;
  tabs: (FilePreviewTab & { compileOutput?: boolean })[] | null;
}) {
  const pendingTabs = switching && uri ? [loadingTab(uri, treeType)] : null;
  const directoryTab =
    !switching && directory?.uri === uri
      ? toDirectoryTab(directory.uri, directory.summary, labels, openParent, {
          resolveImage: directory.resolveImage,
          activeLevelKey,
          onActiveLevelChange,
        })
      : undefined;
  const current = switching ? undefined : tabs?.[0];
  const level = directoryTab?.levels.find(
    (item) => item.key === activeLevelKey,
  );
  const count = directoryTab
    ? (level?.source.content ?? '').length
    : current?.key === uri && current.kind === 'file' && !current.loading
      ? current.source.content?.length
      : undefined;
  return {
    previewTabs: directoryTab ? [directoryTab] : switching ? pendingTabs : tabs,
    current,
    level,
    count,
  };
}
