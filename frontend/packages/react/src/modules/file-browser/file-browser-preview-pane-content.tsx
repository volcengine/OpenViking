import { getMissingResource } from './built-in-labels.js';
import {
  withDirectoryEmptyLabel,
  type ResolvedLabels,
} from './file-browser-labels.js';
import type {
  FilePreviewActions,
  FilePreviewHandle,
} from '../../components/file-preview/index.js';
import { useRef, type RefObject } from 'react';
import { isOvClientError } from '../../client/errors.js';
import { isSystemUri } from '../../shared/resource-uri.js';
import { previewActionContext } from './file-browser-preview-action-source.js';
import type { Locale } from '../../shared/locale.js';
import type { OvRequestOptions } from '../../client/types.js';
import { FileBrowserDetail } from './file-browser-detail.js';
import { FileBrowserEmpty } from './file-browser-empty.js';
import { renderPreviewFooter } from './file-browser-preview-footer.js';
import { FileBrowserFailure } from './file-browser-failure.js';
import type { useFileBrowserAcl } from './use-file-browser-acl.js';
import { useFileBrowserPreviewActions } from './use-file-browser-preview-actions.js';
import type { FileBrowserApi } from './file-browser-state-types.js';
import type { CanEditCompileSkill } from './preview-workflow-types.js';
import type {
  FileBrowserLabels,
  FileBrowserPreviewActions,
  FileBrowserPreviewSlots,
} from './types.js';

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
  onEditingStateChange,
  requestOptions,
  repairFile,
  takeDirectoryRepair,
}: {
  browser: FileBrowserApi;
  previewRef: RefObject<FilePreviewHandle | null>;
  permissions: ReturnType<typeof useFileBrowserAcl>;
  rootUri: string;
  locale: Locale;
  text: ResolvedLabels;
  previewLabels: FileBrowserLabels['preview'];
  readOnly?: boolean;
  previewActions?: FileBrowserPreviewActions;
  canEditCompileSkill?: CanEditCompileSkill;
  previewSlots?: FileBrowserPreviewSlots;
  onEditingStateChange?: (_editing: boolean, _dirty: boolean) => void;
  requestOptions?: OvRequestOptions;
  repairFile?: (_uri: string) => void;
  takeDirectoryRepair?: () => boolean;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const canWrite = !readOnly && permissions.canEdit;
  const {
    currentUri: uri,
    previewTabs: tabs,
    previewKey,
    previewError,
  } = browser;
  const systemDirectoryBody = previewSlots?.systemDirectoryBody;
  const systemEditing = previewSlots?.systemFileEditing;
  const previewTabs =
    (systemDirectoryBody === null || systemDirectoryBody === undefined) &&
    !systemEditing
      ? tabs
      : tabs?.map((tab) => {
          if (
            systemDirectoryBody !== null &&
            systemDirectoryBody !== undefined &&
            tab.kind === 'directory' &&
            isSystemUri(tab.key)
          ) {
            return {
              ...tab,
              slots: { ...tab.slots, emptyFallback: systemDirectoryBody },
            };
          }
          if (
            tab.kind === 'file' &&
            !tab.loading &&
            systemEditing?.uri === tab.key &&
            isSystemUri(tab.key)
          ) {
            return { ...tab, editing: systemEditing.editing };
          }
          return tab;
        });
  const missingResource =
    isOvClientError(previewError) &&
    (previewError.statusCode === notFoundStatus ||
      previewError.code === 'NOT_FOUND');
  const missingText = getMissingResource();
  const tab =
    previewTabs?.find(({ key }) => key === previewKey) ?? previewTabs?.[0];
  const requestTabChange = previewSlots?.requestPreviewTabChange;
  const { setPreviewKey } = browser.actions;
  const onActiveKeyChange = requestTabChange
    ? (key: string) => {
        if (key === tab?.key) {
          setPreviewKey(key);
        } else {
          requestTabChange(() => setPreviewKey(key));
        }
      }
    : setPreviewKey;
  const previewFooter = renderPreviewFooter(browser, tab, locale, text);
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
  const getContext = (context: FilePreviewActions) =>
    previewActionContext(
      context,
      controls.context,
      controls.actionItems,
      {
        ...previewActions,
        copyContent:
          controls.policy.copyContent && previewActions?.copyContent !== false,
      },
      text,
    );
  const actionItems = previewSlots?.actionItems;
  const commandSource = (context: FilePreviewActions) => {
    const extended = getContext(context);
    return typeof actionItems === 'function'
      ? actionItems(extended)
      : (actionItems ?? extended.defaultActions);
  };
  const customActions = previewSlots?.actions;
  const slots = {
    ...previewSlots,
    breadcrumbPending: permissions.pending,
    actions:
      typeof customActions === 'function'
        ? (context: FilePreviewActions) => customActions(getContext(context))
        : customActions,
  };
  return (
    <div ref={ref} className="ov-file-browser__preview-pane">
      {previewTabs?.length ? (
        <FileBrowserDetail
          previewRef={previewRef}
          anchor={browser.previewAnchor}
          levelKey={browser.previewLevelKey}
          onAnchorConsumed={() => {
            if (browser.currentUri) {
              browser.consumeAnchor?.(browser.currentUri);
            }
          }}
          tabs={previewTabs}
          activeKey={previewKey}
          locale={locale}
          labels={withDirectoryEmptyLabel(tab, previewLabels, text)}
          footer={previewFooter}
          titleExtra={permissions.titleExtra}
          readOnly={!canWrite || !controls.policy.edit}
          toolbar={{
            copyPath: previewActions?.copyPath,
            viewSwitch:
              controls.policy.viewSwitch &&
              previewActions?.viewSwitch !== false,
            edit: previewActions?.edit,
          }}
          actions={commandSource}
          previewSlots={slots}
          canEditConflict={canWrite && previewActions?.edit !== false}
          repairFile={repairFile}
          takeDirectoryRepair={takeDirectoryRepair}
          onActiveKeyChange={onActiveKeyChange}
          onEditingStateChange={onEditingStateChange}
          onOpenUri={async (target, options) => {
            const decision = browser.confirmNavigation(target);
            if (decision !== true && !(await decision)) {
              return false;
            }
            // Forward the options: a cross-document fragment travels there, and dropping it
            // opens the file without locating the anchor.
            //
            // 透传 options：跨文档片段在它里面，丢掉就只打开文件、不定位锚点。
            return browser.actions.openResource(target, options);
          }}
          onSave={() => {
            if (browser.previewDashboard?.kind === 'wiki') {
              browser.refreshWikiConflicts();
            }
          }}
        />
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
