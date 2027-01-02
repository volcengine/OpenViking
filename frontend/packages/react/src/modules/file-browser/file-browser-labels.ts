import { i18next } from '../../i18n/instance.js';
import type { SearchMode } from './search-types.js';
import { getPreviewWorkflowCopy } from './preview-workflow-copy.js';
import {
  getBuiltInLabels,
  getRenderErrors,
  getStackedEmpty,
  getEmptySummaries,
} from './built-in-labels.js';
import { useI18nRevision } from '../../shared/locale-context.js';
import type { FileBrowserWorkflowLabels } from './preview-workflow-types.js';
import { type Locale, mergeLabels } from '../../shared/locale.js';

import type {
  FilePreviewLabels,
  FilePreviewTab,
} from '../../components/file-preview/index.js';
import { isFileOnlyNamespaceUri } from '../../shared/resource-uri.js';
import type { FileTreeLabels } from '../../components/file-tree/index.js';
import type { FileBrowserLabels } from './types.js';

/** 模块外壳自己渲染的文案，其余透传给树与预览。 */
export type ShellLabels = Omit<
  FileBrowserLabels,
  'tree' | 'preview' | 'actionBar' | 'dashboard' | 'acl' | 'workflows'
>;

/**
 * 模块外壳的内置文案。树与预览的默认值留在各自组件里，模块不重复一份。
 * Built-in copy of the module shell. The tree and the preview keep their own
 * defaults, so the module does not duplicate them.
 */

/** 解析后的外壳文案，外加透传给两个组件的文案。 */
export interface ResolvedLabels extends Required<ShellLabels> {
  searchCurrentModeLabel: (mode: SearchMode) => string;
  vectorSummaryHints: Record<'find' | 'search', string>;
  workflow: Required<FileBrowserWorkflowLabels>;
  tree: FileTreeLabels | undefined;
  previewLabels: FileBrowserLabels['preview'];
}

/** 逐项合并默认文案；树与预览的文案原样透传，缺省由组件自己兜底。 */
export function resolveLabels(
  labels: FileBrowserLabels | undefined,
  _locale: Locale,
  stacked = false,
): ResolvedLabels {
  const text = mergeLabels(getBuiltInLabels(), labels);
  return {
    ...text,
    searchCurrentModeLabel:
      labels?.searchSwitchMode === undefined
        ? (mode) =>
            i18next.t('file_browser_search_current_mode', '搜索模式：{mode}', {
              mode,
            })
        : (mode) => `${text.searchSwitchMode} (${mode})`,
    vectorSummaryHints: {
      find: labels?.searchModeHints?.find ?? text.searchVectorMode,
      search: labels?.searchModeHints?.search ?? text.searchVectorMode,
    },
    empty: stacked ? (labels?.empty ?? getStackedEmpty()) : text.empty,
    workflow: mergeLabels<Required<FileBrowserWorkflowLabels>>(
      getPreviewWorkflowCopy(),
      labels?.workflows,
    ),
    tree: labels?.tree,
    previewLabels: labels?.preview,
  };
}

/** Shared shell labels followed by explicit preview overrides. */
export function resolvePreviewLabels(text: ResolvedLabels): FilePreviewLabels {
  return mergeLabels<FilePreviewLabels>(
    {
      loading: text.loading,
      previewMode: i18next.t('file_browser_preview_mode', '预览'),
      sourceMode: i18next.t('file_browser_source_mode', '源码'),
      copyPath: i18next.t('file_browser_copy_path', '复制路径'),
      viewSwitch: i18next.t('file_browser_view_switch', '切换视图'),
    },
    text.previewLabels,
  );
}

export function withDirectoryEmptyLabel(
  tab: FilePreviewTab | undefined,
  labels: FilePreviewLabels | undefined,
  text: ResolvedLabels,
): FilePreviewLabels | undefined {
  // 没有摘要的目录（FILE_ONLY 命名空间）正文为空，提示去选中里面的文件，
  // 而不是让宿主以为目录内容丢了。
  //
  // A directory without summaries (a FILE_ONLY namespace) has an empty body, so
  // point at picking one of its files instead of leaving the body unexplained.
  if (tab?.kind === 'directory' && isFileOnlyNamespaceUri(tab.key)) {
    return { ...labels, fileEmpty: text.systemDirectory };
  }
  return labels;
}

export const getDefaultLabels = getBuiltInLabels;

export interface DirectorySummaryLabels {
  l0: string;
  l1: string;
  failure: string;
  l0Empty?: string;
  l1Empty?: string;
}

/** Summary titles are derived from the module resource, including host overrides. */
export function resolveSummaryLabels(
  locale: Locale,
  labels?: FileBrowserLabels,
) {
  const text = resolveLabels(labels, locale);
  const empty = getEmptySummaries();
  const sharedEmpty = labels?.summaryEmpty ?? labels?.preview?.fileEmpty;
  return {
    l0: text.l0Summary,
    l1: text.l1Overview,
    failure: text.summaryFailed,
    l0Empty: labels?.emptyL0Summary ?? sharedEmpty ?? empty.l0,
    l1Empty: labels?.emptyL1Overview ?? sharedEmpty ?? empty.l1,
  };
}

export function resolvePaneLabels(
  labels: FileBrowserLabels | undefined,
  locale: Locale,
) {
  return {
    summaryLabels: resolveSummaryLabels(locale, labels),
    previewLabels: resolvePreviewLabels(resolveLabels(labels, locale)),
  };
}

/** Private render-failure copy; independent of request errors and public label overrides. */
export function useRenderErrors() {
  useI18nRevision();
  return getRenderErrors();
}
