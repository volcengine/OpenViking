import { Typography } from '@arco-design/web-react';
import {
  WikiEditIcon,
  WikiSuccessIcon,
  WikiWarningIcon,
} from '../../icons/index.js';
import { i18next } from '../../i18n/instance.js';
import { MiddleEllipsisPath } from '../middle-ellipsis-path/index.js';
import { ResourceLink } from '../../shared/resource-link/resource-link.js';
import { getResourceLinkHref } from '../../shared/resource-uri.js';
import { WikiActionButton } from './wiki-action-button.js';
import { WikiFileIcon } from './wiki-file-icon.js';
import type {
  WikiDashboardAction,
  WikiDashboardLabels,
  WikiDirectoryData,
} from './types.js';

export function WikiDirectoryFiles({
  data,
  labels: t,
  onOpen,
  onRepairFile,
  defineActions,
}: {
  data: WikiDirectoryData;
  labels: Required<WikiDashboardLabels>;
  onOpen?: (_uri: string) => void;
  onRepairFile?: (uri: string) => void | Promise<void>;
  defineActions?: (_uri: string) => readonly WikiDashboardAction[];
}) {
  return (
    <ul className="ov-wiki-dashboard__files">
      {data.files.map((file) => {
        const fixed = data.fileStates?.[file] === 'fixed';
        const StatusIcon = fixed ? WikiSuccessIcon : WikiWarningIcon;
        const actions = [...(defineActions?.(file) ?? [])];
        if (onRepairFile) {
          actions.push({
            key: 'repair',
            icon: <WikiEditIcon width={14} height={14} />,
            tooltip: i18next.t('file_browser_wiki_repair_file', {
              defaultValue: '修复：{name}',
              name: file.split('/').pop() || file,
            }),
            onClick: () => void onRepairFile(file),
          });
        }
        const content = (
          <>
            <span
              className={`ov-wiki-dashboard__file-status ov-wiki-dashboard__status--${fixed ? 'fixed' : 'unfixed'}`}
            >
              <StatusIcon aria-hidden="true" width={14} height={14} />
              {fixed ? t.fixed : t.hasConflict}
            </span>
            <span className="ov-wiki-dashboard__file-name">
              <WikiFileIcon name={file} />
              <Typography.Ellipsis expandable={false} showTooltip>
                {file.split('/').pop() || file}
              </Typography.Ellipsis>
            </span>
            <span className="ov-wiki-dashboard__file-uri">
              <MiddleEllipsisPath value={file} collapseFromEnd />
            </span>
          </>
        );
        return (
          <li key={file}>
            {getResourceLinkHref(file) ? (
              <ResourceLink
                uri={file}
                onOpenUri={onOpen}
                className="ov-wiki-dashboard__file-link"
              >
                {content}
              </ResourceLink>
            ) : (
              <button
                type="button"
                className="ov-wiki-dashboard__file-link"
                disabled={!onOpen}
                onClick={() => onOpen?.(file)}
              >
                {content}
              </button>
            )}
            {actions.length > 0 ? (
              <div className="ov-wiki-dashboard__actions">
                {actions.map(({ key, ...action }) => (
                  <WikiActionButton key={key} {...action} />
                ))}
              </div>
            ) : null}
          </li>
        );
      })}
    </ul>
  );
}
