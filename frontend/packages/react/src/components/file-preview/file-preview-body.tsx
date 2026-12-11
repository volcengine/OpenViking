import { MonitoringFlow } from '../../shared/monitoring/flow-context.js';
import { useContentMonitoring } from './use-content-monitoring.js';
import { useExposure } from '../../shared/analytics/use-exposure.js';
import { useState } from 'react';
import { useRenderErrors } from './file-preview-labels.js';
import { ErrorBoundary } from '../../shared/error-boundary/error-boundary.js';
import type { Locale } from '../../shared/locale.js';
import type {
  FileViewerState,
  ViewerHandle,
  ViewerViewModeOption,
} from '@openviking/agentic-ui/file-viewer/core';
import type { MarkdownAdapterOptions } from '@openviking/agentic-ui/file-viewer/adapters/markdown';
import type { DirectoryLinkMode } from './file-preview-adapters.js';

import { FilePreviewMedia, mediaKind } from './file-preview-media.js';
import { FilePreviewImageFrame } from './file-preview-image-frame.js';
import { FilePreviewEditor } from './file-preview-editor.js';
import { isEmptyFile } from './file-preview-source.js';
import { EmptyFileState, LoadingState } from './file-preview-state.js';
import { LazyFilePreviewViewer } from './file-preview-lazy-viewer.js';
import type { useFilePreviewEditing } from './use-file-preview-editing.js';
import type {
  FilePreviewFileTab,
  FilePreviewLabels,
  FilePreviewViewMode,
} from './types.js';

export interface FilePreviewBodyProps {
  monitoringTargetKey?: string;
  fileTab: FilePreviewFileTab;
  text: Required<FilePreviewLabels>;
  locale?: Locale;
  viewMode: FilePreviewViewMode;
  editing: ReturnType<typeof useFilePreviewEditing>;
  onViewModeChange: (_mode: FilePreviewViewMode) => void;
  onHandleChange: (_handle: ViewerHandle | null) => void;
  onViewModesChange: (_modes: readonly ViewerViewModeOption[]) => void;
  /** Markdown 正文里的链接被点击时调用。 */
  onLinkClick?: MarkdownAdapterOptions['onLinkClick'];
  directoryLinks?: DirectoryLinkMode;
  /** 读取失败后退出编辑态。Leaves editing after a failed load. */
  onCancelEditing: () => void;
  /** 底座加载状态变化时调用；过渡层用它判断新内容何时就绪。 */
  /** Called when the base's load state changes; the transition uses it as the ready signal. */
  onStateChange?: (
    _state: FileViewerState,
    _error?: unknown,
    _reason?: 'retry',
  ) => void;
  /**
   * 是否向外上报句柄与视图模式。过渡期间后台那一层传 `false`，避免它覆盖屏幕上
   * 那一层的句柄。
   *
   * Whether handles and view modes are reported outward. The background layer passes
   * `false` during a transition so it cannot overwrite the visible layer's handle.
   */
  reports?: boolean;
  /** 这一层自己的加载态开始与结束时调用。 Called when this layer's own loading starts and ends. */
  onLoadingChange?: (_loading: boolean) => void;
}

/**
 * 文件页签的正文：按编辑态、空文件、底座依次短路。内容页签不走这里——它的
 * 正文整块由宿主渲染。
 *
 * The body of a file tab: it short-circuits through editing, empty file and then
 * the base component. A content tab never reaches this — its body is the host's.
 */
function FilePreviewBodyContent({
  fileTab,
  text,
  locale,
  viewMode,
  editing,
  onViewModeChange,
  onHandleChange,
  onViewModesChange,
  onLinkClick,
  directoryLinks,
  onCancelEditing,
  onStateChange,
  reports = true,
  onLoadingChange,
}: FilePreviewBodyProps) {
  const [ready, setReady] = useState(false);
  const exposure = useExposure(
    viewMode === 'source'
      ? 'file_preview_source_show'
      : 'file_preview_content_show',
    fileTab.key + ':' + viewMode,
    undefined,
    ready && reports,
  );
  if (editing.showEditor) {
    return (
      <FilePreviewEditor
        draft={editing.draft}
        annotations={editing.annotations}
        initialAnnotation={editing.initialAnnotation}
        readOnlySuffix={editing.readOnlySuffix}
        source={fileTab.source}
        text={text}
        loading={editing.loadingEdit}
        failed={editing.editFailed}
        saveFailure={editing.saveFailure}
        locale={locale}
        saving={editing.saving}
        onChange={editing.updateDraft}
        onCancel={onCancelEditing}
      />
    );
  }

  // 加载中优先于空文件：`source` 还没填上，不能当成「文件为空」。
  // Loading outranks empty: `source` is not filled in yet, which is not an empty file.
  // Keep the same video loader mounted through download and first-frame decoding.
  const media = mediaKind(fileTab.source);
  if (fileTab.loading && media !== 'video') {
    return fileTab.slots?.loadingFallback ?? <LoadingState text={text} />;
  }

  if (!fileTab.loading && isEmptyFile(fileTab.source)) {
    return (
      fileTab.slots?.emptyFallback ?? (
        <EmptyFileState text={text} label={fileTab.emptyLabel} />
      )
    );
  }

  if (media) {
    return (
      <FilePreviewMedia
        source={fileTab.source}
        kind={media}
        imageKey={fileTab.key}
        loadImageGallery={fileTab.loadImageGallery}
        videoDetails={fileTab.videoDetails}
        loading={fileTab.loading}
        text={text}
        slots={fileTab.slots}
        reports={reports}
        onStateChange={onStateChange}
      />
    );
  }

  return (
    <FilePreviewImageFrame
      elementRef={exposure}
      key={JSON.stringify([
        fileTab.source.path,
        fileTab.source.fileName,
        fileTab.source.url,
      ])}
    >
      <LazyFilePreviewViewer
        tab={fileTab}
        text={text}
        locale={locale}
        viewMode={viewMode}
        onViewModeChange={onViewModeChange}
        onHandleChange={onHandleChange}
        onViewModesChange={onViewModesChange}
        onLinkClick={onLinkClick}
        directoryLinks={directoryLinks}
        onStateChange={(state) => {
          setReady(state === 'ready');
          onStateChange?.(state);
        }}
        reports={reports}
        onLoadingChange={onLoadingChange}
      />
    </FilePreviewImageFrame>
  );
}

export function FilePreviewBody(props: FilePreviewBodyProps) {
  const { source } = props.fileTab;
  const monitoring = useContentMonitoring(props);
  return (
    <MonitoringFlow operation={monitoring.operation}>
      <ErrorBoundary
        monitoringRegion={props.viewMode === 'source' ? 'source' : 'content'}
        message={
          useRenderErrors()[props.editing.showEditor ? 'editor' : 'preview']
        }
        locale={props.locale}
        fallback={props.fileTab.slots?.errorFallback}
        onReset={monitoring.reset}
        onError={(error) => {
          monitoring.caught(error);
          // Promote failed background bodies so their fallback and retry are reachable.
          props.onLoadingChange?.(false);
          props.onStateChange?.('error');
        }}
        resetKeys={[
          props.fileTab.key,
          props.fileTab.loading,
          source.path,
          source.fileName,
          source.fileType,
          source.content,
          source.url,
          source.file,
          props.viewMode,
        ]}
      >
        <FilePreviewBodyContent
          {...props}
          onLoadingChange={(loading) => {
            monitoring.loading(loading);
            props.onLoadingChange?.(loading);
          }}
          onStateChange={(state, error, reason) => {
            monitoring.observe(state, error, reason);
            props.onStateChange?.(state, error, reason);
          }}
        />
      </ErrorBoundary>
    </MonitoringFlow>
  );
}
