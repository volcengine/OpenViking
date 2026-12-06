import type { FileBrowserProps } from './types.js';

/** Keep module configuration and callbacks off the browser's DOM container. */
export function fileBrowserDomProps({
  uri: _uri,
  defaultUri: _defaultUri,
  rootUri: _rootUri,
  defaultExpandedUri: _defaultExpandedUri,
  defaultExpandedUris: _defaultExpandedUris,
  defaultExpansionSnapshot: _defaultExpansionSnapshot,
  revealInitialUri: _revealInitialUri,
  locale: _locale,
  agentConnect: _agentConnect,
  agentConnectOpen: _agentConnectOpen,
  onAgentConnectOpenChange: _onAgentConnectOpenChange,
  onConnectAgent: _onConnectAgent,
  onConnectAgentIntent: _onConnectAgentIntent,
  dashboardKinds: _dashboardKinds,
  experienceDataSource: _experienceDataSource,
  experienceDashboardSlots: _experienceDashboardSlots,
  renderDashboard: _renderDashboard,
  acl: _acl,
  readOnly: _readOnly,
  hideDeniedEntries: _hideDeniedEntries,
  previewActions: _previewActions,
  canEditCompileSkill: _canEditCompileSkill,
  onUriChange: _onUriChange,
  confirmResourceLeave: _confirmResourceLeave,
  onEditingStateChange: _onEditingStateChange,
  onPreviewError: _onPreviewError,
  onSelect: _onSelect,
  getTreeRowAttributes: _getTreeRowAttributes,
  onExpandedUrisChange: _onExpandedUrisChange,
  onExpansionSnapshotChange: _onExpansionSnapshotChange,
  onImportResources: _onImportResources,
  renderImportResources: _renderImportResources,
  previewSlots: _previewSlots,
  slots: _slots,
  labels: _labels,
  requestOptions: _requestOptions,
  ...rest
}: FileBrowserProps) {
  return rest;
}
