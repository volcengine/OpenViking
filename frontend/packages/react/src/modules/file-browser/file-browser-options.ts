import type { UseFileBrowserOptions } from './file-browser-state-types.js';

export function splitFileBrowserOptions({
  rootUri,
  acl,
  readOnly,
  aclLabels,
  dashboardKinds,
  experienceDataSource,
  experienceDashboardSlots,
  renderDashboard,
  dashboardLabels,
  controlled = false,
  summaryLabels,
  accessLabels,
  formatCharacterCount,
  currentUri,
  requestOptions,
  onUriChange,
  confirmLeave,
  onSelect,
  ...expansionOptions
}: UseFileBrowserOptions) {
  return {
    rootUri,
    acl,
    readOnly,
    aclLabels,
    dashboard: {
      dashboardKinds,
      experienceDataSource,
      experienceDashboardSlots,
      renderDashboard,
      dashboardLabels,
    },
    controlled,
    summaryLabels,
    accessLabels,
    formatCharacterCount,
    currentUri,
    requestOptions,
    onUriChange,
    confirmLeave,
    onSelect,
    expansionOptions,
  };
}
