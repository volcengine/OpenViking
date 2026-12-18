import { Typography } from '@arco-design/web-react';
import { WikiEditIcon, WikiWarningIcon } from '../../../icons/index.js';
import { i18next } from '../../../i18n/instance.js';
import { MiddleEllipsisPath } from '../../../components/middle-ellipsis-path/index.js';
import { ResourceLink } from '../../../shared/resource-link/resource-link.js';
import { getResourceLinkHref } from '../../../shared/resource-uri.js';
import { WikiActionButton } from './wiki-action-button.js';
import { WikiFileIcon } from './wiki-file-icon.js';
import type { WikiDashboardLabels, WikiDirectoryData } from './types.js';

export function WikiDirectoryFiles({
  data,
  labels: t,
  onOpen,
  onRepairFile,
}: {
  data: WikiDirectoryData;
  labels: Required<WikiDashboardLabels>;
  onOpen?: (_uri: string) => void;
  onRepairFile?: (uri: string) => void | Promise<void>;
}) {
  return (
    <ul className="ov-wiki-dashboard__files">
      {data.files.map((file) => {
        const content = (
          <>
            <span className="ov-wiki-dashboard__file-status ov-wiki-dashboard__status--unfixed">
              <WikiWarningIcon aria-hidden="true" width={14} height={14} />
              {t.hasConflict}
            </span>
            <span className="ov-wiki-dashboard__file-name">
              <WikiFileIcon name={file} />
              <Typography.Ellipsis expandable={false} showTooltip>
                {file.split('/').pop() || file}
              </Typography.Ellipsis>
            </span>
            <span className="ov-wiki-dashboard__file-uri">
              <MiddleEllipsisPath text={file} collapseFromEnd />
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
            {onRepairFile ? (
              <div className="ov-wiki-dashboard__actions">
                <WikiActionButton
                  icon={<WikiEditIcon width={14} height={14} />}
                  tooltip={i18next.t('file_browser_wiki_repair_file', {
                    defaultValue: '修复：{name}',
                    name: file.split('/').pop() || file,
                  })}
                  onClick={() => void onRepairFile(file)}
                />
              </div>
            ) : null}
          </li>
        );
      })}
    </ul>
  );
}
