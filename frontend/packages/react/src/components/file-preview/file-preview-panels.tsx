import { useContext, useId } from 'react';
import { tabDomId } from '../../shared/primitives/tabs/tab-id.js';
import { FilePreviewLevelTabs } from './file-preview-level-tabs.js';
import type { FilePreviewPanelsProps } from './file-preview-panels-types.js';
import { FilePreviewBody } from './file-preview-body.js';
import { FilePreviewDirectoryBody } from './file-preview-directory.js';
import {
  FilePreviewEditContext,
  useFilePreviewReadyRef,
} from './file-preview-edit-context.js';
import { hasPreviewSource } from './file-preview-source.js';
import { mediaKind } from './media-kind.js';
import { FilePreviewHeader } from './file-preview-header.js';
import {
  FilePreviewTransition,
  needsAsyncLoad,
  probeStatusOf,
} from './file-preview-transition.js';
import { TruncatedNotice } from './file-preview-state.js';
import { FilePreviewVersionNote } from './file-preview-version-note.js';
export function FilePreviewPanels({
  toolbar,
  levelKey,
  onActiveLevelChange,
  contentTab,
  directoryTab,
  fileTab,
  panelProps,
  panelClass,
  text,
  locale,
  actions,
  actionContext,
  editing,
  viewMode,
  viewModesPending,
  setViewMode,
  onHandleChange,
  onViewModesChange,
  linkClickHandler,
  activeTab,
}: FilePreviewPanelsProps) {
  const levelsId = useId();
  const resourceFileLinks = useContext(
    FilePreviewEditContext,
  )?.resourceFileLinks;
  const excludedActions = [
    ...(toolbar?.excludedActions ?? []),
    ...(activeTab.toolbar?.excludedActions ?? []),
  ];
  const toolbarOptions = { excludedActions };
  const { panelRef, attachPanel } = useFilePreviewReadyRef(
    fileTab,
    actionContext,
    !excludedActions.includes('edit'),
  );
  if (contentTab) {
    // 内容页签整块交给宿主：组件只画页签行，正文不套任何容器，也没有标题行
    // ——组件不知道该在那里显示什么，套一层只会限制宿主的排版。
    //
    // A content tab hands its whole body to the host: only the tab row is ours,
    // with no container and no header in between.
    return (
      <div {...panelProps} className={`${panelClass} ${panelClass}--content`}>
        {contentTab.content}
      </div>
    );
  }

  if (directoryTab) {
    return (
      <div {...panelProps} className={panelClass}>
        <FilePreviewDirectoryBody
          toolbar={toolbarOptions}
          tab={directoryTab}
          text={text}
          locale={locale}
          actions={actionContext}
          editing={editing}
          viewMode={viewMode}
          viewModesPending={viewModesPending}
          onViewModeChange={setViewMode}
          onHandleChange={onHandleChange}
          onViewModesChange={onViewModesChange}
          onLinkClick={linkClickHandler}
          onCancelEditing={actionContext.cancelEditing}
        />
      </div>
    );
  }

  if (!fileTab) return null;
  const levelLabel =
    fileTab.levels?.length && levelKey !== undefined
      ? tabDomId(levelsId, levelKey)
      : undefined;

  return (
    <div {...panelProps} className={panelClass} ref={attachPanel}>
      <FilePreviewHeader
        path={fileTab.source.path}
        fileName={fileTab.source.fileName}
        canOpenParent={Boolean(fileTab.operations?.openParent)}
        breadcrumbPending={Boolean(
          fileTab.loading ||
          fileTab.breadcrumbPending ||
          (viewModesPending &&
            !excludedActions.includes('viewSwitch') &&
            fileTab.slots?.actions === undefined &&
            !editing.showEditor &&
            hasPreviewSource(fileTab.source) &&
            !mediaKind(fileTab.source)),
        )}
        hiddenPathMenu={fileTab.slots?.hiddenPathMenu}
        titleExtra={fileTab.slots?.titleExtra}
        slotActions={fileTab.slots?.actions}
        extraActions={fileTab.slots?.extraActions}
        toolbar={toolbarOptions}
        actionItems={fileTab.actions}
        actions={actionContext}
        text={text}
        onOpenParent={(uri) => void actions.openParent(activeTab, uri)}
      />
      <FilePreviewLevelTabs
        id={levelsId}
        levels={fileTab.levels}
        activeKey={levelKey}
        onSelect={onActiveLevelChange}
        label={text.viewSwitch}
        disabled={actionContext.busy}
      />
      <div
        className="ov-file-preview__body"
        role={levelLabel ? 'tabpanel' : undefined}
        aria-labelledby={levelLabel}
      >
        <FilePreviewTransition
          identity={JSON.stringify([fileTab.key, levelKey])}
          tab={fileTab}
          needsLoad={needsAsyncLoad(fileTab.source)}
          text={text}
        >
          {({ tab: layerTab, onProbeStatus, reports, onLoadingChange }) => (
            <FilePreviewBody
              fileTab={layerTab}
              onLoadingChange={onLoadingChange}
              text={text}
              locale={locale}
              viewMode={viewMode}
              editing={editing}
              onViewModeChange={setViewMode}
              onHandleChange={onHandleChange}
              onViewModesChange={(modes) => {
                if (layerTab === fileTab) onViewModesChange(modes);
              }}
              onLinkClick={linkClickHandler}
              directoryLinks={
                resourceFileLinks
                  ? layerTab.operations?.openUri
                    ? 'resources'
                    : 'anchors'
                  : undefined
              }
              onCancelEditing={actionContext.cancelEditing}
              onStateChange={(state) => {
                const status = probeStatusOf(state);
                onProbeStatus(status);
                if (
                  (status === 'failed' || status === 'confirm') &&
                  layerTab === fileTab &&
                  viewModesPending
                )
                  onViewModesChange([]);
              }}
              reports={reports}
            />
          )}
        </FilePreviewTransition>
      </div>
      {fileTab.source.truncated ? <TruncatedNotice text={text} /> : null}
      {editing.versionNotCreated ? (
        <p
          className="ov-file-preview__notice ov-file-preview__notice--version"
          role="status"
        >
          {text.versionNotCreated}
        </p>
      ) : null}
      {fileTab.slots?.footer ? (
        <div className="ov-file-preview__footer">{fileTab.slots.footer}</div>
      ) : null}
      {editing.versionNoteOpen && fileTab.editing ? (
        <FilePreviewVersionNote
          text={text}
          triggerRef={panelRef}
          onClose={() => editing.finishVersionNote()}
          onConfirm={editing.finishVersionNote}
        />
      ) : null}
    </div>
  );
}
