import { Button, Popover, Tooltip } from '@arco-design/web-react';
import type { ReactElement } from 'react';

import { WikiHistoryIcon } from '../../../icons/index.js';
import { UserAvatar } from '../../../components/user-avatar/index.js';
import type { WikiConflict, WikiDashboardLabels } from './types.js';

type Props = {
  conflict: WikiConflict;
  resolvedBy?: string;
  labels: Required<WikiDashboardLabels>;
};

function RepairByline({ copy, name }: { copy: string; name: string }) {
  return (
    <span className="ov-wiki-dashboard__repair-byline">
      <UserAvatar name={name} compact />
      <Tooltip content={copy}>
        <span>{copy}</span>
      </Tooltip>
    </span>
  );
}

function RepairSummary({
  conflict,
  resolvedBy,
  labels,
  children,
}: Props & { children: ReactElement }) {
  return (
    <Popover
      title={labels.repairSummary}
      trigger="click"
      position="top"
      escToClose
      className="ov-wiki-dashboard__repair-summary"
      content={
        <>
          <p>{conflict.fixPlan.trim() || labels.repairSummaryUnavailable}</p>
          {resolvedBy && (
            <div className="ov-wiki-dashboard__repair-operator">
              <span>{labels.resolvedBy}</span>
              <RepairByline
                name={resolvedBy}
                copy={labels.repairBy(resolvedBy)}
              />
            </div>
          )}
        </>
      }
    >
      {children}
    </Popover>
  );
}

export function WikiRepairDetails({
  conflict,
  resolvedBy,
  labels,
}: Props & { resolvedBy: string }) {
  return (
    <span className="ov-wiki-dashboard__repair">
      <RepairByline
        name={resolvedBy}
        copy={labels.repairBy(resolvedBy, conflict.resolutionSource)}
      />
      <RepairSummary
        conflict={conflict}
        resolvedBy={resolvedBy}
        labels={labels}
      >
        <Button type="text" size="mini" htmlType="button">
          {labels.repairDetails}
        </Button>
      </RepairSummary>
    </span>
  );
}

export function WikiRepairHistory(props: Props) {
  return (
    <RepairSummary {...props}>
      <Button
        type="text"
        size="mini"
        iconOnly
        htmlType="button"
        aria-label={props.labels.repairHistory}
        icon={<WikiHistoryIcon width={14} height={14} />}
      />
    </RepairSummary>
  );
}
