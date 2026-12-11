import type { FileViewerCoreProps } from '@openviking/agentic-ui/file-viewer/core';
import { useMemo, useRef } from 'react';
import { FilePreviewLoadingReporter } from './file-preview-loading-reporter.js';
import { LoadFailedState, LoadingState } from './file-preview-state.js';
import type { FilePreviewFileTab, FilePreviewLabels } from './types.js';

/** Keep renderer slots stable while reading the host's latest fallback content. */
export function useFilePreviewViewerSlots(
  tabSlots: FilePreviewFileTab['slots'],
  text: Required<FilePreviewLabels>,
  onLoadingChange?: (_loading: boolean) => void,
) {
  const latest = useRef({ text, tabSlots, onLoadingChange });
  latest.current = { text, tabSlots, onLoadingChange };

  const hasHostConfirm = Boolean(tabSlots?.confirmFallback);
  const hasHostDownload = Boolean(tabSlots?.downloadFallback);
  return useMemo<FileViewerCoreProps['slots']>(() => {
    // 分支在调用时才决定：`slots` 只建一次（空依赖），而宿主可能在挂载后换页签
    // 或增删插槽。创建时定死「用宿主的还是内置的」，切到没有该插槽的页签后会继续
    // 渲染上一页的节点，表现为空白。
    //
    // Decide the branch when called: `slots` is built once while the host may switch
    // tabs or add/remove slots afterwards. Fixing it at creation time would keep
    // rendering the previous tab's node after switching, showing up as a blank body.
    // 加载态起止经 reporter 上报：外壳 `ready` 之后渲染器的遮罩还会再停一两帧。
    // Loading start and end go through the reporter: the renderer's overlay lingers.
    const loadingSlot = () => (
      <FilePreviewLoadingReporter
        onLoadingChange={(loading) => latest.current.onLoadingChange?.(loading)}
      >
        {latest.current.tabSlots?.loadingFallback ?? (
          <LoadingState text={latest.current.text} />
        )}
      </FilePreviewLoadingReporter>
    );
    const errorSlot: NonNullable<FileViewerCoreProps['slots']>['error'] = ({
      retry,
    }) => {
      const own = latest.current.tabSlots?.errorFallback;
      if (typeof own === 'function') {
        return <>{own(retry)}</>;
      }
      if (own) {
        return <>{own}</>;
      }
      return <LoadFailedState text={latest.current.text} onRetry={retry} />;
    };
    // 只传宿主提供的插槽；优先级由底座决定。
    // Only supply host slots; the base owns their precedence.
    // 传稳定 wrapper，内部从 `latest.current` 读当前组件并转发 props。直接传宿主
    // 组件会把它冻在这一帧：同一 key 下宿主换了组件，memo 不重建，界面停在旧组件。
    //
    // A stable wrapper reads the current component from `latest.current` and forwards
    // props; passing the host's component directly would freeze it at this frame.
    const confirmSlot: NonNullable<FileViewerCoreProps['slots']>['confirm'] = (
      props,
    ) => {
      const Host = latest.current.tabSlots?.confirmFallback;
      return Host ? <Host {...props} /> : null;
    };
    const downloadSlot: NonNullable<
      FileViewerCoreProps['slots']
    >['downloadFallback'] = (props) => {
      const { tabSlots } = latest.current;
      const Host = tabSlots?.downloadFallback;
      if (Host) {
        return <Host {...props} />;
      }
      return null;
    };
    return {
      loading: loadingSlot,
      error: errorSlot,
      ...(hasHostConfirm ? { confirm: confirmSlot } : {}),
      ...(hasHostDownload ? { downloadFallback: downloadSlot } : {}),
    };
    // 依赖用「哪些插槽存在」而非对象身份：宿主每次渲染都会重建 `slots`，用对象
    // 会让 memo 每帧重建、底座重挂渲染器（表现为点击后正文闪一下）。
    //
    // Key on which slots exist, not object identity: the host rebuilds `slots` every
    // render, and keying on it would remount the base renderer on every click.
  }, [hasHostConfirm, hasHostDownload]);
}
