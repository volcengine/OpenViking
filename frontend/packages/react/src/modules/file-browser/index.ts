export { FileBrowser } from './file-browser.js';
export { AclModal } from './acl/acl-modal.js';
export { createMarkdownAnchorLocator } from '../../shared/markdown/locate-markdown-anchor.js';
export type {
  FileBrowserLabels,
  FileBrowserWorkflowLabels,
  FileBrowserDashboardLabels,
  FileBrowserProps,
  FileBrowserDashboardSlotProps,
  FileBrowserImportResourcesSlotProps,
  FileBrowserExpansionSnapshot,
  FileBrowserComponent,
  FileBrowserHandle,
  FileBrowserOpenResourceOptions,
  FileBrowserPreviewSlots,
  FileBrowserPreviewActions,
  FileBrowserPreviewActionContext,
} from './types.js';

export type { FileBrowserExperienceDataSource } from './experience-data-source.js';
export type { FileBrowserDashboard } from './dashboard-model.js';

export type {
  FileBrowserAclLevel,
  FileBrowserAclEntry,
  FileBrowserAclReport,
  FileBrowserAclContext,
  FileBrowserAclPrincipalPage,
  FileBrowserAclOptions,
  FileBrowserAclLabels,
} from './acl-types.js';
export type { FileBrowserActionBarLabels } from '../../components/file-browser-action-bar/types.js';

export type {
  FileBrowserPreviewActionsSlotProps,
  FileBrowserFooterMetaSlotProps,
} from './preview-types.js';

export type { ErrorFallbackSlotProps } from '../../shared/error-boundary/types.js';
