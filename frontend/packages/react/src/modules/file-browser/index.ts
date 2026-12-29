export { FileBrowser } from './file-browser.js';
export { createMarkdownAnchorLocator } from '../../shared/markdown/locate-markdown-anchor.js';
export type {
  FileBrowserProps,
  FileBrowserEditingOptions,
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

export type { FileBrowserWikiConflicts } from './wiki-dashboard/host.js';
export type { FileBrowserDashboard } from './dashboard-model.js';

export type {
  FileBrowserAclContext,
  FileBrowserAclPrincipalPage,
  FileBrowserAclOptions,
} from './acl-types.js';

export type {
  FileBrowserFooterMetaSlotProps,
  FileBrowserCompileConfigurationSlotProps,
} from './preview-types.js';
export type { FileBrowserCompileSourcePickerSlotProps } from './preview-workflow-types.js';

export type { ErrorFallbackSlotProps } from '../../shared/error-boundary/types.js';
export type {
  ExperienceDataSource,
  ExperienceListPage,
} from '../experience-dashboard/experience-data-source.js';
export type {
  ExperienceDashboardData,
  ExperienceDirectoryData,
  ExperienceDays,
  ExperienceItem,
  ExperienceOutcome,
  ExperienceSourceGroup,
  ExperienceTrajectory,
  ExperienceTrajectoryMessages,
} from '../experience-dashboard/types.js';
