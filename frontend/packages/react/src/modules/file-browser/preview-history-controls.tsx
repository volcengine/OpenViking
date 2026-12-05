import { Switch, Tooltip, Select } from '@arco-design/web-react';

import { PathCopyButton } from '../../shared/path-copy-button/path-copy-button.js';

import type { usePreviewHistory } from './use-preview-history.js';
import type { PreviewHistoryProps } from './preview-history.js';
import type {
  FileBrowserWorkflowLabels,
  PreviewHistoryEntry,
} from './preview-workflow-types.js';
export function historyVersionLabel(
  entry: PreviewHistoryEntry,
  locale: PreviewHistoryProps['locale'],
) {
  if (!entry.timestamp) return entry.title;
  const parts = new Intl.DateTimeFormat(locale, {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(new Date(entry.timestamp * 1000));
  const part = (type: string) =>
    parts.find((item) => item.type === type)?.value;
  return `${part('year')}-${part('month')}-${part('day')} ${part('hour')}:${part('minute')}`;
}

export function historyVersionBadge(
  entry: PreviewHistoryEntry,
  deleted: boolean,
  text: FileBrowserWorkflowLabels,
) {
  if (deleted) return text.deletedBadge;
  return entry.restored ? text.rollbackBadge : undefined;
}

export function PreviewHistoryControls({
  history,
  text,
  locale,
  comparison = false,
}: {
  history: ReturnType<typeof usePreviewHistory>;
  text: PreviewHistoryProps['text'];
  locale: PreviewHistoryProps['locale'];
  comparison?: boolean;
}) {
  const entries = history.query.data ?? [];
  return (
    <div
      className={
        comparison
          ? 'ov-file-history__comparison-control'
          : 'ov-file-history__directory-version-controls'
      }
    >
      {comparison ? <span>{text.comparisonVersion}</span> : null}
      <Select
        aria-label={comparison ? text.comparisonVersion : text.selectVersion}
        value={
          comparison
            ? history.base?.id
            : history.selected?.id
              ? (comparison ? history.base?.id : history.selected?.id)!
              : undefined
        }
        disabled={history.query.loading || !entries.length}
        onChange={(value: unknown) => {
          if (typeof value === 'string') {
            if (comparison) history.setBaseId(value);
            else history.select(value);
          } else if (comparison) history.setBaseId(undefined);
        }}
      >
        {entries
          .filter((entry) => !comparison || entry.id !== history.selected?.id)
          .map((entry) => {
            const badge = historyVersionBadge(
              entry,
              history.deletedIds.has(entry.id),
              text,
            );
            return (
              <Select.Option key={entry.id} value={entry.id}>
                {historyVersionLabel(entry, locale)}
                {badge ? (
                  <span className="ov-file-history__version-badge">
                    {badge}
                  </span>
                ) : null}
              </Select.Option>
            );
          })}
      </Select>
      {!comparison ? (
        <>
          <span>{text.compareChanges}</span>
          <Switch
            size="small"
            aria-label={text.compareChanges}
            checked={history.compare}
            disabled={!history.canCompare}
            onChange={history.setCompare}
          />
        </>
      ) : null}
    </div>
  );
}

export function PreviewHistoryPath({
  path,
  text,
  onCopy,
}: {
  path: string;
  text: PreviewHistoryProps['text'];
  onCopy: () => Promise<boolean>;
}) {
  return (
    <div className="ov-file-history__file-path">
      <Tooltip trigger={['hover', 'focus']} escToClose content={path}>
        <span>{path}</span>
      </Tooltip>
      <PathCopyButton
        key={path}
        label={text.copyPath}
        successLabel={text.pathCopied ?? text.copied}
        failureLabel={text.copyFailed}
        onClick={onCopy}
      />
    </div>
  );
}
