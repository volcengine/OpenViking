import { Tooltip } from '@arco-design/web-react';
import { useRef, useState } from 'react';
import { WikiEditIcon, WikiWarningIcon } from '../../../icons/index.js';
import { i18next } from '../../../i18n/instance.js';
import { MiddleEllipsisPath } from '../../../components/middle-ellipsis-path/index.js';
import { ResourceLink } from '../../../shared/resource-link/resource-link.js';
import { getResourceLinkHref } from '../../../shared/resource-uri.js';
import { WikiActionButton } from './wiki-action-button.js';
import { WikiFileIcon } from './wiki-file-icon.js';
import type { WikiDashboardLabels, WikiDirectoryData } from './types.js';

function WikiFileNameText({ fileName }: { fileName: string }) {
  const ref = useRef<HTMLSpanElement>(null);
  const [open, setOpen] = useState(false);
  return (
    <Tooltip
      triggerProps={{ mouseEnterDelay: 0 }}
      content={fileName}
      popupVisible={open}
      onVisibleChange={(visible) => {
        const el = ref.current;
        setOpen(visible && Boolean(el && el.scrollWidth > el.clientWidth));
      }}
    >
      <span ref={ref} className="ov-wiki-dashboard__file-name-text">
        {fileName}
      </span>
    </Tooltip>
  );
}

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
        const fileName = file.split('/').pop() || file;
        const content = (
          <>
            <span className="ov-wiki-dashboard__file-status ov-wiki-dashboard__status--unfixed">
              <WikiWarningIcon aria-hidden="true" width={14} height={14} />
              {t.hasConflict}
            </span>
            <span className="ov-wiki-dashboard__file-name">
              <WikiFileIcon name={file} />
              <WikiFileNameText fileName={fileName} />
            </span>
            <span className="ov-wiki-dashboard__file-uri">
              <MiddleEllipsisPath text={file} focusable />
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
