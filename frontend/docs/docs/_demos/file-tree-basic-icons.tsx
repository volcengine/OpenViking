import { Button } from '@arco-design/web-react';

import {
  ExperienceBoardIcon,
  WikiBoardIcon,
  WikiConflictBoardIcon,
  getFileTypeColor,
  getFileTypeIcon,
  resolveFileTypeIconKey,
} from '@openviking/react/icons';
import type { Indicator as IndicatorValue } from '#file-tree-basic-data';
const INDICATOR = {
  display: 'inline-flex',
  alignItems: 'center',
  justifyContent: 'center',
  padding: 0,
  border: 0,
  background: 'none',
  cursor: 'pointer',
  flex: 'none',
  width: 24,
  height: 24,
  borderRadius: 4,
} as const;

export function Indicator({
  indicator,
  text,
}: {
  indicator: IndicatorValue;
  text: { experience: string; conflict: string; wiki: string };
}) {
  const pending = indicator.kind === 'wiki' && indicator.pendingConflicts;
  const label =
    indicator.kind === 'experience'
      ? text.experience
      : pending
        ? text.conflict
        : text.wiki;
  return (
    <Button
      htmlType="button"
      title={label}
      aria-label={label}
      onClick={(event) => event.stopPropagation()}
      style={{
        ...INDICATOR,
        color: pending
          ? 'var(--ov-ui-color-warning, var(--ov-ui-warning-default))'
          : 'var(--ov-ui-color-status-success, var(--ov-ui-status-success-default))',
      }}
    >
      {indicator.kind === 'experience' ? (
        <ExperienceBoardIcon width={12} height={12} aria-hidden />
      ) : pending ? (
        <WikiConflictBoardIcon width={12} height={12} aria-hidden />
      ) : (
        <WikiBoardIcon width={12} height={12} aria-hidden />
      )}
    </Button>
  );
}

/** Renders the file icon the icon set maps to this name, in its brand colour. */
export function FileTypeIcon({ name }: { name: string }) {
  const Icon = getFileTypeIcon(name);
  return (
    <Icon
      aria-hidden="true"
      focusable="false"
      width={16}
      height={16}
      style={{ color: getFileTypeColor(resolveFileTypeIconKey(name)) }}
    />
  );
}
