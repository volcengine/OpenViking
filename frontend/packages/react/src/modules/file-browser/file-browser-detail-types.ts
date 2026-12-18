import type { Locale } from '../../shared/locale.js';
import {
  type FilePreviewTab,
  type FilePreviewHandle,
  type FilePreviewActionSource,
  type FilePreviewToolbarOptions,
  type FilePreviewHeaderSlots,
} from '../../components/file-preview/index.js';
import { type ReactNode, type RefObject } from 'react';
import type { FileBrowserLabels, FileBrowserPreviewActions } from './types.js';
import type { FileBrowserOpenResourceOptions } from './resource-navigation-types.js';

export interface FileBrowserDetailProps {
  previewRef: RefObject<FilePreviewHandle | null>;
  tabs: readonly FilePreviewTab[];
  activeKey: string | null;
  locale: Locale;
  labels?: FileBrowserLabels['preview'];
  footer?: ReactNode;
  titleExtra?: ReactNode;
  readOnly?: boolean;
  previewSlots?: FilePreviewHeaderSlots;
  toolbar?: FilePreviewToolbarOptions;
  actions?: FilePreviewActionSource;
  canEditConflict: boolean;
  repairFile?: (uri: string) => void;
  takeDirectoryRepair?: () => boolean;
  locateDirectoryRepair?: FileBrowserPreviewActions['locateDirectoryRepair'];
  onActiveKeyChange: (key: string) => void;
  onEditingStateChange?: (editing: boolean, dirty: boolean) => void;
  onOpenUri: (
    uri: string,
    options?: FileBrowserOpenResourceOptions,
  ) => Promise<boolean>;
  onSave?: () => void;
  /**
   * 跨文档链接的片段：目标正文渲染完成后，在本次实例的正文里定位到该锚点。
   * Fragment of a cross-document link, located inside this instance's body once the
   * target renders.
   */
  anchor?: string;
  /** 片段定位完成后调用，避免重新进入同一文件时重放。 Called once the fragment is located. */
  onAnchorConsumed?: () => void;
  /** 当前摘要层级；切换层级时重新定位片段。 Current summary level. */
  levelKey?: string;
}
