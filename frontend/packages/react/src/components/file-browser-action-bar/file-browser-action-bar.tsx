import { Button, Divider, Drawer } from '@arco-design/web-react';
import { withMonitoring } from '../../shared/monitoring/with-monitoring.js';
import { useTrack } from '../../shared/analytics/use-track.js';
import {
  useExposure,
  useOpenExposure,
} from '../../shared/analytics/use-exposure.js';

import { getI18nLocale } from '../../i18n/instance.js';
import { useI18nRevision } from '../../shared/locale-context.js';
import { useId, useRef, useState } from 'react';
import { ConnectAgentIcon, ImportIcon } from '../../icons/index.js';
import { ImportResourcesButton } from './import-resources-button.js';
import { resolveFileBrowserActionBarLabels } from './labels.js';

import { AgentConnect } from '../agent-connect/index.js';
import type { FileBrowserActionBarProps } from './types.js';

/**
 * 文件浏览操作栏：连接 Agent 与导入资源。
 *
 * 传入 agentConnect 时内置右侧接入抽屉，也可通过插槽渲染自定义接入。
 * 没有可见操作时不渲染操作栏，导入操作支持宿主包装默认按钮。
 *
 * The file browser action bar: connect an agent, import resources.
 *
 * agentConnect enables the right-side drawer; a slot supplies a host-owned entry.
 * Nothing renders without visible actions; hosts can wrap the default import button.
 */
function FileBrowserActionBarView({
  agentConnect,
  connectAgent: ConnectAgent,
  onImportResources,
  importDisabled = false,
  importResources: ImportResources,
  labels,
  className,
  ...rest
}: FileBrowserActionBarProps) {
  const track = useTrack();
  useI18nRevision();
  const connectExposure = useExposure('file_browser_connect_agent_show');
  const triggerRef = useRef<HTMLButtonElement>(null);
  const drawerId = useId();
  const [drawerOpen, requestDrawerOpen] = useState(false);
  const drawerExposure = useOpenExposure(
    'file_browser_agent_connect_drawer_show',
    drawerOpen,
  );
  const text = resolveFileBrowserActionBarLabels(labels);
  const showConnect = Boolean(agentConnect || ConnectAgent);
  const connectButton = (
    <Button
      ref={(node) => {
        triggerRef.current = node instanceof HTMLButtonElement ? node : null;
        connectExposure?.(triggerRef.current);
      }}
      htmlType="button"
      type="text"
      className="ov-file-browser-action-bar__action ov-inline-button"
      aria-haspopup={agentConnect ? 'dialog' : undefined}
      aria-controls={agentConnect ? drawerId : undefined}
      aria-expanded={agentConnect ? drawerOpen : undefined}
      onClick={() => {
        track('file_browser_connect_agent_click');
        if (agentConnect) {
          requestDrawerOpen(true);
        }
      }}
    >
      <span className="ov-file-browser-action-bar__icon" aria-hidden="true">
        <ConnectAgentIcon />
      </span>
      <span className="ov-file-browser-action-bar__label">
        {text.connectAgent}
      </span>
    </Button>
  );
  const importButton = (
    <ImportResourcesButton
      disabled={importDisabled}
      htmlType="button"
      type="text"
      className="ov-file-browser-action-bar__action ov-inline-button"
      onClick={() => {
        if (importDisabled) return;
        track('file_browser_import_resources_click');
        onImportResources?.();
      }}
    >
      <span className="ov-file-browser-action-bar__icon" aria-hidden="true">
        <ImportIcon width={16} height={16} />
      </span>
      <span className="ov-file-browser-action-bar__label">
        {text.importResources}
      </span>
    </ImportResourcesButton>
  );
  const importEntry = ImportResources ? (
    <ImportResources trigger={importButton} disabled={importDisabled} />
  ) : ImportResources === undefined && onImportResources ? (
    importButton
  ) : null;
  const showImport =
    importEntry !== null &&
    importEntry !== undefined &&
    typeof importEntry !== 'boolean';
  if (!showConnect && !showImport) {
    return null;
  }

  return (
    <div
      {...rest}
      className={['ov-file-browser-action-bar', className]
        .filter(Boolean)
        .join(' ')}
    >
      {ConnectAgent && !agentConnect ? (
        <ConnectAgent trigger={connectButton} />
      ) : showConnect ? (
        connectButton
      ) : null}
      {/* 分隔线只在两个操作都在时出现：一个操作没有相邻项可分隔。 */}
      {/* The divider appears only when both entries are present: a single entry has
          no neighbour to separate from. */}
      {showConnect && showImport ? (
        <Divider
          className="ov-file-browser-action-bar__divider"
          type="vertical"
        />
      ) : null}
      {agentConnect ? (
        <Drawer
          visible={drawerOpen}
          title={text.connectAgent}
          width="min(1000px, 100vw)"
          footer={null}
          unmountOnExit
          escToExit
          maskClosable
          wrapClassName="ov-file-browser-action-bar__drawer"
          bodyStyle={{ display: 'flex', flexDirection: 'column', padding: 0 }}
          onCancel={() => requestDrawerOpen(false)}
          afterClose={() => triggerRef.current?.focus()}
        >
          <div
            id={drawerId}
            ref={drawerExposure}
            lang={getI18nLocale()}
            className="ov-file-browser-action-bar__drawer-body"
          >
            <AgentConnect {...agentConnect} />
          </div>
        </Drawer>
      ) : null}
      {showImport ? (
        <span className="ov-file-browser-action-bar__import-slot">
          {importEntry}
        </span>
      ) : null}
    </div>
  );
}

export const FileBrowserActionBar = withMonitoring(
  FileBrowserActionBarView,
  'FileBrowserActionBar',
);
