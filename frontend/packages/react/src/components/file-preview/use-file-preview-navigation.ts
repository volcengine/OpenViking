import { useLayoutEffect, useImperativeHandle, useRef, type Ref } from 'react';
import { useTrack } from '../../shared/analytics/use-track.js';
import type { FilePreviewHandle, FilePreviewTab } from './types.js';
import type { useFilePreviewEditing } from './use-file-preview-editing.js';
import type { useFilePreviewViewState } from './use-file-preview-view-state.js';
import { afterLeaving } from './use-file-preview-leave.js';

interface Options extends Pick<
  ReturnType<typeof useFilePreviewViewState>,
  'setViewMode' | 'setViewModes' | 'viewerHandle'
> {
  actionContext: import('./types.js').FilePreviewActions;
  tabs: readonly FilePreviewTab[];
  activeTab: FilePreviewTab;
  currentKey: string;
  levelKey?: string;
  selectLevel: (key: string) => void;
  editing: ReturnType<typeof useFilePreviewEditing>;
  onSelect?: (key: string) => void;
  onActiveChange?: (key: string) => void;
  confirmLeave: FilePreviewHandle['confirmLeave'];
}

export function useFilePreviewNavigation(
  ref: Ref<FilePreviewHandle>,
  {
    actionContext,
    tabs,
    activeTab,
    currentKey,
    levelKey,
    selectLevel,
    editing,
    onSelect,
    onActiveChange,
    setViewMode,
    setViewModes,
    viewerHandle,
    confirmLeave,
  }: Options,
) {
  const track = useTrack();
  const navigation = {
    tabs,
    activeTab,
    levelKey,
    selectLevel,
    editing,
    onSelect,
    onActiveChange,
  };
  const latest = useRef(navigation);
  const committed = useRef<typeof actionContext | null>(null);
  // Only an editor from the committed view may save. A stale shortcut must
  // neither persist its captured draft nor write through to the next file.
  useLayoutEffect(() => {
    latest.current = navigation;
    committed.current = actionContext;
    return () => {
      committed.current = null;
    };
  });
  const hasTarget = (key: string) =>
    latest.current.tabs.some((tab) => tab.key === key && !tab.disabled);
  const canLeaveCurrent = () =>
    !latest.current.editing.saving &&
    latest.current.activeTab.key === activeTab.key &&
    latest.current.levelKey === levelKey;
  const select = (key: string) => {
    if (editing.saving || (key === currentKey && key === activeTab.key))
      return false;
    if (!hasTarget(key)) return false;
    // Sync an invalid controlled key to the rendered tab without leaving its draft.
    const switching = key !== activeTab.key;
    return afterLeaving(!switching || confirmLeave(), () => {
      if (!canLeaveCurrent() || !hasTarget(key)) return;
      const current = latest.current;
      // Controlled hosts may defer or reject the request. The committed tab
      // identity already owns editor cleanup, the viewer handle and its mode.
      if (switching && current.onSelect) {
        current.editing.discard(current.activeTab);
        setViewMode('preview');
        setViewModes(undefined);
        viewerHandle.current = null;
      }
      track('file_preview_tab_change');
      current.onSelect?.(key);
      current.onActiveChange?.(key);
    });
  };
  useImperativeHandle(ref, () => ({
    getEditor: () => ({
      editing: actionContext.editing,
      busy: actionContext.busy,
      dirty: editing.dirty,
      draft: actionContext.draft,
      path: actionContext.path,
      save: () =>
        committed.current === actionContext &&
        actionContext.editing &&
        !actionContext.busy
          ? actionContext.saveEditing()
          : Promise.resolve(false),
    }),
    setActiveTab: select,
    confirmLeave,
    getActiveTab: () => activeTab.key,
    getViewerHandle: () =>
      activeTab.kind === 'file' ? viewerHandle.current : null,
  }));
  return {
    selectTab: select,
    selectLevel: (key: string) => {
      if (editing.saving || editing.loadingEdit || key === levelKey) return;
      afterLeaving(confirmLeave(), () => {
        const current = latest.current;
        const tab = current.activeTab;
        if (
          !canLeaveCurrent() ||
          tab.kind !== 'file' ||
          !tab.levels?.some((level) => level.key === key && !level.disabled)
        )
          return;
        // Controlled selections may be declined; their draft stays with the current level.
        if (tab.activeLevelKey === undefined) current.editing.discard(tab);
        current.selectLevel(key);
      });
    },
  };
}
