import { Tooltip } from '@arco-design/web-react';
import FactIcon from '../../../../../icons/svg/dashboards/conflict-fact.svg?react';
import OpinionIcon from '../../../../../icons/svg/dashboards/conflict-opinion.svg?react';
import type { WikiConflict, WikiDashboardLabels } from './types.js';

export function ConflictType({
  conflict: { conflictType: type },
  labels: t,
}: {
  conflict: WikiConflict;
  labels: Required<WikiDashboardLabels>;
}) {
  const TypeIcon =
    type === 'opinion' ? OpinionIcon : type === 'fact' ? FactIcon : undefined;
  const description =
    type === 'opinion'
      ? t.opinionDescription
      : type === 'fact'
        ? t.factDescription
        : undefined;
  return (
    <Tooltip content={description} disabled={!description}>
      <span className="ov-wiki-dashboard__conflict-type">
        {TypeIcon && <TypeIcon aria-hidden="true" />}
        <span>
          {type
            ? t[type === 'human_conclusion' ? 'humanConclusion' : type]
            : null}
        </span>
      </span>
    </Tooltip>
  );
}
