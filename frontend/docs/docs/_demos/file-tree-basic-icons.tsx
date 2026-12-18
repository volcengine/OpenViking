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
        shape="circle"
        htmlType="button"
        aria-label={label}
        onClick={(event) => {
          event.stopPropagation();
          onOpen(label);
        }}
        style={{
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
    </Tooltip>
  );
}
