import type { FileBrowserProps } from './types.js';

/** Keep module configuration and callbacks off the browser's DOM container. */
export function fileBrowserDomProps({
  uri: _uri,
  defaultUri: _defaultUri,
  rootUri: _rootUri,

  agentConnect: _agentConnect,
  experienceDataSource: _experienceDataSource,
  systemFileEditing: _systemFileEditing,
  acl: _acl,
  readOnly: _readOnly,
  previewActions: _previewActions,
  onNavigate: _onNavigate,
  defaultExpansion: _defaultExpansion,
  confirmResourceLeave: _confirmResourceLeave,
  onEditingStateChange: _onEditingStateChange,
  onExpansionSnapshotChange: _onExpansionSnapshotChange,
  onImportResources: _onImportResources,
  slots: _slots,
  ...rest
}: FileBrowserProps) {
  return rest;
}
