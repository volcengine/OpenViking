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
  // A confirmed folder can list its children while both summaries are pending.
  const pending = switching ? pendingTabs?.[0] : current;
  const loadingDirectory =
    pending?.kind === 'directory' &&
    pending.loading &&
    pending.levels[0].key === 'l0'
      ? {
          ...toDirectoryTab(
            pending.key,
            { abstract: '', overview: '' },
            labels,
            openParent,
            { activeLevelKey, onActiveLevelChange },
          ),
          loading: true,
        }
      : undefined;
  const shownDirectory = directoryTab ?? loadingDirectory;
  const level = directoryTab?.levels.find(
    (item) => item.key === activeLevelKey,
  );
  const count = directoryTab
    ? level?.source.content?.length
    : current?.key === uri && current.kind === 'file' && !current.loading
      ? current.source.content?.length
      : undefined;
  const summaryErrors =
    !switching && directory?.uri === uri
      ? {
          l0: directory.summary.abstractError,
          l1: directory.summary.overviewError,
        }
      : undefined;
  return {
    previewTabs: shownDirectory
      ? [shownDirectory]
      : switching
        ? pendingTabs
        : tabs,
    current,
    level,
    count,
    summaryErrors,
  };
}

export function previewBrowserFields<
  M,
  W,
  P extends {
    monitoring: M;
    wikiSaveFeedback: W;
    fileReadFailed: boolean;
    isCompileOutput: boolean;
    summaryErrors?: { l0?: string; l1?: string };
    hasDirectorySummary: boolean;
    footer?: string;
    updatedAt?: string;
    expiresAt?: string | null;
  },
>(preview: P, blocked: unknown) {
  return {
    previewMonitoring: preview.monitoring,
    wikiSaveFeedback: preview.wikiSaveFeedback,
    fileReadFailed: !blocked && preview.fileReadFailed,
    previewIsCompile: preview.isCompileOutput,
    summaryErrors: preview.summaryErrors,
    previewHasDirectorySummary: preview.hasDirectorySummary,
    previewFooter: preview.footer,
    previewUpdatedAt: preview.updatedAt,
    previewExpiresAt: preview.expiresAt,
  };
}
