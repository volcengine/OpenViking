import {
  fileBrowserPreviewPresentation,
  PreviewActionsContext,
} from './file-browser-preview-presentation.js';
import { withSystemPreviewSlots } from './system-preview-slots.js';
import { getMissingResource } from './built-in-labels.js';
import { withDirectoryEmptyLabel } from './file-browser-labels.js';
import { useRef } from 'react';
import { isOvClientError } from '../../client/errors.js';
import { FileBrowserDetail } from './file-browser-detail.js';
import { FileBrowserEmpty } from './file-browser-empty.js';
import { renderPreviewFooter } from './file-browser-preview-footer.js';
import { FileBrowserFailure } from './file-browser-failure.js';
import { useFileBrowserPreviewActions } from './use-file-browser-preview-actions.js';
import type { FileBrowserPreviewPaneProps } from './file-browser-detail-types.js';

const notFoundStatus = 404;

export function FileBrowserPreviewPaneContent({
  browser,
  previewRef,
  permissions,
  rootUri,
  locale,
  text,
  previewLabels,
  readOnly,
  previewActions,
  canEditCompileSkill,
  previewSlots,
  systemFileEditing: systemEditing,
  requestPreviewTabChange: requestTabChange,
  onEditingStateChange,
  requestOptions,
  repairFile,
  takeDirectoryRepair,
}: FileBrowserPreviewPaneProps) {
  const ref = useRef<HTMLDivElement>(null);
  const canWrite = !readOnly && permissions.canEdit;
  const {
    currentUri: uri,
    previewTabs: tabs,
    previewKey,
    previewError,
  } = browser;
  const systemDirectoryBody = previewSlots?.systemDirectoryBody;

  const previewTabs = withSystemPreviewSlots(
    tabs,
    systemDirectoryBody,
    systemEditing,
  );
  const missingResource =
    isOvClientError(previewError) &&
    (previewError.statusCode === notFoundStatus ||
      previewError.code === 'NOT_FOUND');
  const missingText = getMissingResource();
  const tab =
    previewTabs?.find(({ key }) => key === previewKey) ?? previewTabs?.[0];

  const { setPreviewKey } = browser.actions;
  const onActiveChange = requestTabChange
    ? (key: string) => {
        if (key === tab?.key) {
          setPreviewKey(key);
        } else {
          requestTabChange(() => setPreviewKey(key));
        }
      }
    : setPreviewKey;
  const previewFooter = renderPreviewFooter(
    browser,
    tab,
    locale,
    text,
    previewSlots?.footerMeta,
  );
  const controls = useFileBrowserPreviewActions({
    uri,
    rootUri,
    isFile: tab?.kind === 'file',
    enabled: Boolean(tab && tab.kind !== 'content' && !tab.loading),
    dashboard: browser.previewDashboard,
    onUpdated: () => {
      void browser.actions.refresh().catch(() => undefined);
    },
    canWrite,
    canEditCompileSkill,
    allowSystemEdit:
      tab?.kind === 'file' &&
      Boolean(tab.editing) &&
      systemEditing?.uri === tab.key,
    canManage: !readOnly && permissions.canDelete,
    options: previewActions,
    locale,
    text,
    requestOptions,
    triggerRef: ref,
    onDeleted: (uri) => {
      // Success is final; subsequent navigation/refresh errors have their own UI.
      const parent = uri.slice(0, uri.lastIndexOf('/')) || rootUri;
      void browser.actions.openUri(parent).catch(() => undefined);
      void browser.actions.refresh().catch(() => undefined);
    },
  });
  const { commandSource, slots, binding, toolbar } =
    fileBrowserPreviewPresentation(
      controls,
      previewActions,
      previewSlots,
      permissions.pending,
      text,
    );
  return (
    <div ref={ref} className="ov-file-browser__preview-pane">
      {previewTabs?.length ? (
        <PreviewActionsContext.Provider value={binding}>
          <FileBrowserDetail
            previewRef={previewRef}
            anchor={browser.previewAnchor}
            levelKey={browser.previewLevelKey}
            onAnchorConsumed={() => {
              if (browser.currentUri)
                browser.consumeAnchor?.(browser.currentUri);
            }}
            tabs={previewTabs}
            activeKey={previewKey}
            locale={locale}
            labels={withDirectoryEmptyLabel(tab, previewLabels, text)}
            footer={previewFooter}
            titleExtra={permissions.titleExtra}
            readOnly={!canWrite || !controls.policy.edit}
            toolbar={toolbar}
            actions={commandSource}
            previewSlots={slots}
            canEditConflict={
              canWrite && !previewActions?.excludedActions?.includes('edit')
            }
            repairFile={repairFile}
            takeDirectoryRepair={takeDirectoryRepair}
            locateDirectoryRepair={previewActions?.locateDirectoryRepair}
            onActiveChange={onActiveChange}
            onEditingStateChange={onEditingStateChange}
            onOpenUri={async (target, options) => {
              const decision = browser.confirmNavigation(target);
              if (decision !== true && !(await decision)) return false;
              // Forward the options: a cross-document fragment travels there, and dropping it
              // opens the file without locating the anchor.
              //
              // 透传 options：跨文档片段在它里面，丢掉就只打开文件、不定位锚点。
              return browser.actions.openResource(target, options);
            }}
            onSave={() => {
              if (browser.previewDashboard?.kind === 'wiki')
                browser.refreshWikiConflicts();
            }}
          />
        </PreviewActionsContext.Provider>
      ) : uri && previewError ? (
        <div className="ov-file-browser__detail">
          <FileBrowserFailure
            message={missingResource ? missingText : text.error}
            detail={missingResource ? undefined : previewError.message}
            tone={missingResource ? 'neutral' : 'error'}
            retryLabel={text.retry}
            onRetry={() => void browser.actions.refresh()}
          />
        </div>
      ) : (
        <div className="ov-file-browser__detail">
          {browser.currentUri ? (
            <p className="ov-file-browser__hint" role="status">
              {text.loading}
            </p>
          ) : (
            <FileBrowserEmpty label={text.empty} />
          )}
        </div>
      )}
      {controls.dialog}
    </div>
  );
}
