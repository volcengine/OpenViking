import type { UseFileBrowserOptions } from './file-browser-state-types.js';

export function splitFileBrowserOptions({
  rootUri,
  acl,
  readOnly,
  aclLabels,
  locale,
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
    locale,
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
