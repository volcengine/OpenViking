import { Tabs } from '@arco-design/web-react';
import { cloneElement, isValidElement, useId, useState } from 'react';
import type { ReactElement } from 'react';
import { tabDomId } from './use-file-preview-ids.js';
import { mediaKind } from './media-kind.js';
import { hasPreviewSource, levelToFileTab } from './file-preview-source.js';
import type { Locale } from '../../shared/locale.js';
import type { MarkdownAdapterOptions } from '@openviking/agentic-ui/file-viewer/adapters/markdown';

import type {
  ViewerHandle,
  ViewerViewModeOption,
} from '@openviking/agentic-ui/file-viewer/core';

import { FilePreviewBody } from './file-preview-body.js';
import { FilePreviewHeader } from './file-preview-header.js';
import {
  FilePreviewTransition,
  needsAsyncLoad,
  probeStatusOf,
} from './file-preview-transition.js';
import { LoadingState } from './file-preview-state.js';
import type { useFilePreviewEditing } from './use-file-preview-editing.js';
import type {
  FilePreviewActions,
  FilePreviewDirectoryTab,
  FilePreviewLabels,
  FilePreviewViewMode,
  FilePreviewToolbarOptions,
} from './types.js';

/**
 * 目录页签的正文：标题行之下多一层同级视图切换（L0 摘要 / L1 总览），每一级
 * 各自是一份 Markdown，走与文件页签相同的渲染路径。
 *
 * 这一层属于目录这种实体：文件没有同级视图可切，给它加同样的插槽只会留一个
 * 永远空着的位置。
 *
 * The body of a directory tab: one extra level of sibling switching between
 * summary levels (L0 / L1) under the header, each level its own Markdown going
 * through the same rendering path as a file tab.
 *
 * That level belongs to the directory entity: a file has no sibling views to
 * switch, so giving it the same slot would only leave a permanently empty space.
 */
export interface FilePreviewDirectoryBodyProps {
  toolbar?: FilePreviewToolbarOptions;
  tab: FilePreviewDirectoryTab;
  text: Required<FilePreviewLabels>;
  locale?: Locale;
  actions: FilePreviewActions;
  editing: ReturnType<typeof useFilePreviewEditing>;
  viewMode: FilePreviewViewMode;
  viewModesPending: boolean;
  onViewModeChange: (_mode: FilePreviewViewMode) => void;
  onHandleChange: (_handle: ViewerHandle | null) => void;
  onViewModesChange: (_modes: readonly ViewerViewModeOption[]) => void;
  onLinkClick?: MarkdownAdapterOptions['onLinkClick'];
  onCancelEditing: () => void;
}

/**
 * 把某一级摘要包装成文件页签的形状，正文渲染因此只有一条路径。
 * Wraps one level as a file tab so the body has exactly one rendering path.
 */

export function FilePreviewDirectoryBody({
  toolbar,
  tab,
  text,
  locale,
  actions,
  editing,
  viewMode,
  viewModesPending,
  onViewModeChange,
  onHandleChange,
  onViewModesChange,
  onLinkClick,
  onCancelEditing,
}: FilePreviewDirectoryBodyProps) {
  // 层级由外层持有（复制正文要跟着当前层级），这里只补一个非受控时的初值。
  // The level is owned by the outer component, because copy-content follows it; this
  // only supplies the uncontrolled default.
  const [internalKey, setInternalKey] = useState(
    () => tab.defaultActiveLevelKey ?? tab.levels[0].key,
  );
  const requestedKey = tab.activeLevelKey ?? internalKey;
  const activeKey =
    tab.levels.find((level) => level.key === requestedKey)?.key ??
    tab.levels[0].key;
  const fileTab =
    levelToFileTab(tab, activeKey) ?? levelToFileTab(tab, tab.levels[0].key);
  const tabsId = useId();
  const changeLevel = (key: string) => {
    if (key === activeKey) return;
    if (tab.activeLevelKey === undefined) setInternalKey(key);
    tab.onActiveLevelChange?.(key);
  };

  // 层级 key 对不上时 `levelToFileTab` 会返回 undefined；此时不渲染标题行与
  // 正文，避免用一个不存在的页签去取渲染数据。
  //
  // A mismatched level key leaves `levelToFileTab` undefined; skip the header and
  // body rather than rendering from a tab that does not exist.
  if (!fileTab) return null;
  const body = tab.levels.find((level) => level.key === activeKey)?.body;
  const pendingLevel = body == null;
  const header = (
    <FilePreviewHeader
      path={fileTab.source.path}
      fileName={fileTab.source.fileName}
      canOpenParent={Boolean(tab.operations?.openParent)}
      breadcrumbPending={Boolean(
        tab.breadcrumbPending ||
        (pendingLevel &&
          (tab.loading ||
            (viewModesPending &&
              !actions.canSwitchView &&
              !toolbar?.excludedActions?.includes('viewSwitch') &&
              tab.slots?.actions === undefined &&
              hasPreviewSource(fileTab.source) &&
              !mediaKind(fileTab.source)))),
      )}
      hiddenPathMenu={tab.slots?.hiddenPathMenu}
      titleExtra={tab.slots?.titleExtra}
      slotActions={tab.slots?.actions}
      extraActions={tab.slots?.extraActions}
      toolbar={toolbar}
      actionItems={tab.actions}
      actions={actions}
      text={text}
      onOpenParent={(uri) => void tab.operations?.openParent?.(uri)}
    />
  );
  // Custom levels can render independently of the summary requests.
  if (tab.loading && !tab.levels.some((level) => level.body != null)) {
    return (
      <>
        {header}
        <div className="ov-file-preview__body">
          <LoadingState text={text} />
        </div>
      </>
    );
  }

  const content = body ?? (tab.loading ? <LoadingState text={text} /> : null);
  return (
    <>
      {header}
      {/* 同级视图切换：下划线页签，位于标题行与正文之间。 */}
      {/* Sibling switching: underlined tabs between the header and the body. */}
      {tab.levels.length > 1 ? (
        <Tabs
          type="line"
          headerPadding={false}
          activeTab={activeKey}
          className="ov-file-preview__levels"
          aria-label={text.viewSwitch}
          renderTabTitle={(node, info) =>
            isValidElement(node)
              ? cloneElement(node as ReactElement<{ id?: string }>, {
                  id: tabDomId(tabsId, String(info.key)),
                })
              : node
          }
          onChange={changeLevel}
        >
          {tab.levels.map((level) => (
            <Tabs.TabPane key={level.key} title={level.label} />
          ))}
        </Tabs>
      ) : null}
      <div
        className="ov-file-preview__body"
        role={tab.levels.length > 1 ? 'tabpanel' : undefined}
        aria-labelledby={
          tab.levels.length > 1 ? tabDomId(tabsId, activeKey) : undefined
        }
      >
        {content ?? (
          <FilePreviewTransition
            identity={fileTab.key}
            tab={fileTab}
            targetKey={tab.key}
            needsLoad={needsAsyncLoad(fileTab.source)}
            text={text}
          >
            {(layer) => (
              <FilePreviewBody
                fileTab={layer.tab}
                monitoringTargetKey={layer.targetKey}
                onLoadingChange={layer.onLoadingChange}
                text={text}
                locale={locale}
                viewMode={viewMode}
                editing={editing}
                onViewModeChange={onViewModeChange}
                onHandleChange={onHandleChange}
                onViewModesChange={(modes) => {
                  if (layer.tab === fileTab) {
                    onViewModesChange(modes);
                  }
                }}
                onLinkClick={onLinkClick}
                directoryLinks={
                  tab.operations?.openUri ? 'resources' : 'anchors'
                }
                onCancelEditing={onCancelEditing}
                onStateChange={(state) => {
                  const status = probeStatusOf(state);
                  layer.onProbeStatus(status);
                  if (
                    (status === 'failed' || status === 'confirm') &&
                    layer.tab === fileTab &&
                    viewModesPending
                  ) {
                    onViewModesChange([]);
                  }
                }}
                reports={layer.reports}
              />
            )}
          </FilePreviewTransition>
        )}
      </div>
      {tab.slots?.footer ? (
        <div className="ov-file-preview__footer">{tab.slots.footer}</div>
      ) : null}
    </>
  );
}
