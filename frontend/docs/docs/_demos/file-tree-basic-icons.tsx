import { Button, Tooltip } from '@arco-design/web-react';

import {
  ExperienceBoardIcon,
  WikiBoardIcon,
  WikiConflictBoardIcon,
} from '@openviking/react/icons';
import type { Indicator as IndicatorValue } from '#file-tree-basic-data';
export function Indicator({
  indicator,
  onOpen,
  text,
}: {
  indicator: IndicatorValue;
  onOpen: (label: string) => void;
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
    <Tooltip content={label} trigger={['hover', 'focus']}>
      <Button
        type="text"
        size="mini"
        htmlType="button"
        aria-label={label}
        onClick={(event) => {
          event.stopPropagation();
          onOpen(label);
        }}
        style={{
          width: 24,
          height: 24,
          padding: 0,
          borderRadius: 4,
          color: pending
            ? 'var(--ov-ui-color-dashboard-warning, var(--ov-ui-dashboard-warning-default))'
            : indicator.kind === 'wiki'
              ? 'var(--ov-ui-color-dashboard-success, #0aa6a6)'
              : 'var(--ov-ui-color-dashboard-success, var(--ov-ui-dashboard-success-default))',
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
    </Tooltip>
  );
}
