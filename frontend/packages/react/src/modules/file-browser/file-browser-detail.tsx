import type { Locale } from '../../shared/locale.js';
import {
  FilePreview,
  type FilePreviewTab,
  type FilePreviewHandle,
  type FilePreviewActionSource,
  type FilePreviewToolbarOptions,
  type FilePreviewHeaderSlots,
} from '../../components/file-preview/index.js';
import {
  useCallback,
  useEffect,
  useRef,
  type ReactNode,
  type RefObject,
} from 'react';
import { FilePreviewEditContext } from '../../components/file-preview/file-preview-edit-context.js';
import { dashboardKey } from './dashboard-model.js';
import { isEditableText } from './preview-policy.js';
import { openPreviewLink } from './preview-links.js';

import type { FileBrowserLabels } from './types.js';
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
  onActiveKeyChange: (key: string) => void;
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

export function FileBrowserDetail({
  previewRef,
  tabs,
  activeKey,
  locale,
  labels,
  footer,
  titleExtra,
  readOnly,
  previewSlots,
  toolbar,
  actions,
  canEditConflict,
  repairFile,
  takeDirectoryRepair,
  onActiveKeyChange,
  onOpenUri,
  onSave,
  anchor,
  onAnchorConsumed,
  levelKey,
}: FileBrowserDetailProps) {
  const pendingEdit = useRef<{ key: string; matchText: string } | null>(null);
  const onFileReady = useCallback(
    (key: string, startEditing?: (matchText?: string) => void) => {
      const pending = pendingEdit.current;
      if (pending?.key === key) {
        pendingEdit.current = null;
        if (canEditConflict) startEditing?.(pending.matchText);
      } else if (canEditConflict && startEditing && takeDirectoryRepair?.()) {
        startEditing();
      }
    },
    [canEditConflict, takeDirectoryRepair],
  );
  const detailRef = useRef<HTMLDivElement>(null);
  // The target body arrives in two stages: the file read finishes, then the lazily loaded
  // renderer mounts and paints the Markdown. The anchor can only be located after the
  // second stage, so the lookup is retried until the element appears or the target changes.
  //
  // 目标正文分两步到位：文件读取完成，随后懒加载的渲染器挂载并渲染 Markdown。锚点只能在
  // 第二步之后定位，因此持续重试直到元素出现或目标改变。
  useEffect(() => {
    if (!anchor) return;
    let id = anchor;
    try {
      id = decodeURIComponent(anchor);
    } catch {
      // Keep the raw fragment when it is not valid percent-encoding.
    }
    // A level switch mounts both layers while the transition runs, and the incoming layer
    // briefly shows the outgoing content — so `aria-hidden` alone would match the wrong
    // layer. The layer element is a descendant of the body, not an ancestor, so the check
    // walks up from each candidate heading instead of from the body.
    //
    // 层级切换期间两层同时挂载，且新层会短暂显示旧内容——只靠 `aria-hidden` 会命中错误
    // 的层。层节点是正文的后代而非祖先，因此从每个候选标题向上找所属层，而不是从正文
    // 向下判断。
    const find = () => {
      const nodes = Array.from(
        detailRef.current?.querySelectorAll('.ov-file-preview__body [id]') ??
          [],
      );
      for (const node of nodes) {
        if (node.id !== id && node.id !== `user-content-${id}`) continue;
        // Only the layer committed to the current target may own the heading: during a
        // transition the outgoing layer still renders the previous content inside the
        // visible slot, and the incoming one is still stale.
        //
        // 只有已提交到当前目标的那一层才能拥有标题：过渡期间旧层仍在可见槽位里渲染上一份
        // 内容，新层还处于 stale 状态。
        const layer = node.closest('[data-ov-preview-layer]');
        if (layer?.getAttribute('data-ov-preview-layer') !== 'current')
          continue;
        if (node.closest('[aria-hidden="true"]')) continue;
        if (node.closest('.ov-file-preview__layer--hidden')) continue;
        return node;
      }
      return undefined;
    };
    const scroll = () => {
      const target = find();
      if (!target) return false;
      target.scrollIntoView({ block: 'start' });
      return true;
    };
    if (scroll()) {
      onAnchorConsumed?.();
      return;
    }
    // Stop as soon as the element is found; otherwise keep watching until the renderer
    // paints it. A bounded window covers the case where the target never appears.
    //
    // 找到元素即停止；否则持续观察直到渲染器画出它。目标始终不出现时由有界窗口收尾。
    const observer = new MutationObserver(() => {
      if (scroll()) {
        onAnchorConsumed?.();
        observer.disconnect();
      }
    });
    if (detailRef.current) {
      observer.observe(detailRef.current, { childList: true, subtree: true });
    }
    return () => observer.disconnect();
  }, [anchor, activeKey, levelKey, onAnchorConsumed]);
  const conflictFile = canEditConflict
    ? tabs.find(
        (tab) =>
          tab.kind === 'file' &&
          !tab.disabled &&
          dashboardKey(tab.key) === activeKey &&
          isEditableText(tab.key),
      )
    : undefined;
  const editFile = conflictFile
    ? (matchText: string) => {
        pendingEdit.current = { key: conflictFile.key, matchText };
        onActiveKeyChange(conflictFile.key);
      }
    : null;
  return (
    <div ref={detailRef} className="ov-file-browser__detail">
      <FilePreviewEditContext.Provider
        value={{
          editFile,
          repairFile,
          onFileReady,
          resourceFileLinks: !tabs.some(
            (item) =>
              (item.key === activeKey || !activeKey) &&
              item.kind === 'file' &&
              item.operations?.openUri,
          ),
        }}
      >
        <FilePreview
          ref={previewRef}
          tabs={
            decorateTabs(
              tabs,
              footer,
              titleExtra,
              readOnly,
              previewSlots,
              actions,
              onOpenUri,
              onSave,
            ) as [FilePreviewTab, ...FilePreviewTab[]]
          }
          toolbar={toolbar}
          activeKey={activeKey ?? undefined}
          locale={locale}
          labels={labels}
          onActiveKeyChange={(key) => {
            pendingEdit.current = null;
            onActiveKeyChange(key);
          }}
        />
      </FilePreviewEditContext.Provider>
    </div>
  );
}

function decorateTabs(
  tabs: readonly FilePreviewTab[],
  footer: ReactNode,
  titleExtra: ReactNode,
  readOnly?: boolean,
  previewSlots?: FilePreviewHeaderSlots,
  actions?: FilePreviewActionSource,
  onOpenUri?: (
    uri: string,
    options?: FileBrowserOpenResourceOptions,
  ) => Promise<boolean>,
  onSave?: () => void,
): readonly FilePreviewTab[] {
  return tabs.map((tab) => {
    if (tab.kind === 'content') return tab;
    const editableTab =
      tab.kind === 'file' && readOnly
        ? {
            ...tab,
            editing: undefined,
            levels: tab.levels?.map((level) => ({
              ...level,
              editing: undefined,
            })),
          }
        : tab;
    return {
      ...editableTab,
      ...(editableTab.kind === 'file' && editableTab.editing && onSave
        ? {
            editing: {
              ...editableTab.editing,
              onSave: (value: string) => {
                editableTab.editing?.onSave?.(value);
                onSave();
              },
            },
          }
        : {}),
      actions: actions ?? tab.actions,
      operations: {
        ...tab.operations,
        openUri:
          tab.operations?.openUri ??
          (onOpenUri
            ? (target) => openPreviewLink(editableTab, target, onOpenUri)
            : undefined),
      },
      slots: {
        ...tab.slots,
        hiddenPathMenu:
          previewSlots?.hiddenPathMenu ?? tab.slots?.hiddenPathMenu,
        breadcrumbPending:
          previewSlots?.breadcrumbPending || tab.slots?.breadcrumbPending,
        actions:
          previewSlots?.actions === undefined
            ? tab.slots?.actions
            : previewSlots.actions,
        footer: tab.slots?.footer ?? footer,
        titleExtra: (
          <>
            {tab.slots?.titleExtra}
            {titleExtra}
          </>
        ),
        extraActions: previewSlots?.extraActions ? (
          <>
            {tab.slots?.extraActions}
            {previewSlots?.extraActions}
          </>
        ) : (
          tab.slots?.extraActions
        ),
      },
    };
  });
}
