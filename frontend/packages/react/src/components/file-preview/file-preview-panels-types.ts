import type { MarkdownAdapterOptions } from '@openviking/agentic-ui/file-viewer/adapters/markdown';
import type {
  ViewerHandle,
  ViewerViewModeOption,
} from '@openviking/agentic-ui/file-viewer/core';
import type { HTMLAttributes } from 'react';
import type { Locale } from '../../shared/locale.js';
import type { FilePreviewPanelActions } from './file-preview-edit-context.js';
import type { useFilePreviewActions } from './use-file-preview-actions.js';
import type { useFilePreviewEditing } from './use-file-preview-editing.js';
import type {
  FilePreviewContentTab,
  FilePreviewDirectoryTab,
  FilePreviewFileTab,
  FilePreviewLabels,
  FilePreviewProps,
  FilePreviewTab,
  FilePreviewViewMode,
} from './types.js';

/**
 * 页签正文的三种渲染分支：内容页签整块交给宿主，目录页签多一层摘要切换，文件
 * 页签走底座。
 *
 * 单独成文件是因为三条分支的参数加起来让主组件超出了行数上限；分支本身仍是
 * 主组件的一次渲染，没有引入新的状态。
 *
 * The three ways a tab body renders: a content tab hands the whole body to the
 * host, a directory tab adds one summary-switching layer, and a file tab goes
 * through the base component.
 *
 * It lives in its own file because the three branches' parameters pushed the main
 * component past the line limit; it is still one render of that component and
 * introduces no state of its own.
 */
export interface FilePreviewPanelsProps {
  toolbar?: FilePreviewProps['toolbar'];
  contentTab?: FilePreviewContentTab;
  directoryTab?: FilePreviewDirectoryTab;
  fileTab?: FilePreviewFileTab;
  levelKey?: string;
  onActiveLevelChange: (key: string) => void;
  panelProps: HTMLAttributes<HTMLDivElement>;
  panelClass: string;
  text: Required<FilePreviewLabels>;
  locale?: Locale;
  actions: ReturnType<typeof useFilePreviewActions>;
  actionContext: FilePreviewPanelActions;
  editing: ReturnType<typeof useFilePreviewEditing>;
  viewMode: FilePreviewViewMode;
  viewModesPending: boolean;
  setViewMode: (mode: FilePreviewViewMode) => void;
  onHandleChange: (handle: ViewerHandle | null) => void;
  onViewModesChange: (modes: readonly ViewerViewModeOption[]) => void;
  linkClickHandler?: MarkdownAdapterOptions['onLinkClick'];
  activeTab: FilePreviewTab;
}
