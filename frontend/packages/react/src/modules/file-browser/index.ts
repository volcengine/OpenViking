export { FileBrowser } from './file-browser.js';
export { createMarkdownAnchorLocator } from '../../shared/markdown/locate-markdown-anchor.js';
export type {
  FileBrowserProps,
  FileBrowserDashboardSlotProps,
  FileBrowserImportResourcesSlotProps,
  FileBrowserExpansionSnapshot,
  FileBrowserComponent,
  FileBrowserHandle,
  FileBrowserOpenResourceOptions,
  FileBrowserNavigation,
  FileBrowserWriteTarget,
  FileBrowserSlots,
  FileBrowserConnectSlotProps,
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
} from './acl-types.js';

export type {
  FileBrowserPreviewActionsSlotProps,
  FileBrowserFooterMetaSlotProps,
} from './preview-types.js';

export type { ErrorFallbackSlotProps } from '../../shared/error-boundary/types.js';
