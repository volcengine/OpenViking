import { dashboardLabels } from './dashboard-labels.js';
import type { FileBrowserDashboardLabels } from './types.js';
import {
  ExperienceBoardIcon,
  WikiBoardIcon,
  WikiConflictBoardIcon,
} from '../../icons/index.js';
import type { FileBrowserDashboard } from './dashboard-model.js';
import { Tooltip } from '@arco-design/web-react';

export function DashboardIndicator({
  dashboard,
  labels,
  onOpen,
}: {
  dashboard: FileBrowserDashboard;
  locale?: 'en-US' | 'zh-CN';
  labels?: FileBrowserDashboardLabels;
  onOpen: (uri: string) => void;
}) {
  if (dashboard.kind === 'wiki' && dashboard.pendingConflicts === false)
    return null;
  const text = dashboardLabels(labels);
  const label =
    dashboard.kind === 'experience'
      ? text.openExperience
      : dashboard.pendingConflicts
        ? text.wikiConflicts
        : text.openWiki;
  const Icon =
    dashboard.kind === 'experience'
      ? ExperienceBoardIcon
      : dashboard.pendingConflicts
        ? WikiConflictBoardIcon
        : WikiBoardIcon;
  const statusClass =
    dashboard.kind !== 'wiki'
      ? ''
      : dashboard.pendingConflicts === true
        ? ' ov-file-browser__dashboard--pending'
        : dashboard.pendingConflicts === undefined
          ? ' ov-file-browser__dashboard--unknown'
          : '';
  return (
    <Tooltip
      trigger={['hover', 'focus']}
      escToClose
      content={label}
      position="right"
    >
      <button
        type="button"
        className={`ov-file-browser__dashboard ov-file-browser__dashboard--${dashboard.kind}${statusClass}`}
        aria-label={label}
        onClick={(event) => {
          event.stopPropagation();
          onOpen(dashboard.uri);
        }}
      >
        <Icon width={12} height={12} />
      </button>
    </Tooltip>
  );
}
