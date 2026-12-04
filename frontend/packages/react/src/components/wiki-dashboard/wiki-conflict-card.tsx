import { useId, useState, type ReactNode } from 'react';
import { Tooltip } from '@arco-design/web-react';
import {
  WikiEditIcon,
  WikiWarningIcon,
  WikiSuccessIcon,
} from '../../icons/index.js';
import { WikiActionButton } from './wiki-action-button.js';
import ChevronIcon from '../../../../icons/svg/dashboards/filter-chevron.svg?react';
import { ConflictType } from './wiki-conflict-type.js';
import { WikiRepairDetails, WikiRepairHistory } from './wiki-repair-details.js';
import type {
  WikiConflict,
  WikiDashboardAction,
  WikiDashboardLabels,
} from './types.js';

export function WikiConflictCard({
  conflict,
  path,
  labels: t,
  showConflictType,
  actions = [],
  onOpenUri,
  onEditConflict,
  details,
}: {
  conflict: WikiConflict;
  path?: string;
  labels: Required<WikiDashboardLabels>;
  showConflictType?: boolean;
  actions?: readonly WikiDashboardAction[];
  onOpenUri?: () => void;
  onEditConflict?: ((_conflict: WikiConflict) => void) | null;
  details?: ReactNode;
}) {
  const [expanded, setExpanded] = useState(false);
  const id = useId();
  const fixed = conflict.state === 'fixed';
  const resolvedBy = conflict.resolvedBy?.trim();
  const StatusIcon = fixed ? WikiSuccessIcon : WikiWarningIcon;
  const isEditAction = onEditConflict !== undefined;
  const hasFileAction = !fixed && (isEditAction || Boolean(path));
  const hasActions = fixed || hasFileAction || actions.length > 0;
  const actionCount = Number(fixed) + Number(hasFileAction) + actions.length;
  const fileAction = isEditAction
    ? onEditConflict && (() => onEditConflict(conflict))
    : onOpenUri;
  return (
    <article className="ov-wiki-dashboard__conflict">
      <div className="ov-wiki-dashboard__conflict-header">
        <div
          role={fixed ? undefined : 'button'}
          tabIndex={fixed ? undefined : 0}
          aria-label={conflict.description}
          aria-expanded={fixed ? undefined : expanded}
          aria-controls={fixed ? undefined : id}
          onClick={fixed ? undefined : () => setExpanded(!expanded)}
          onKeyDown={(event) => {
            if (fixed || event.target !== event.currentTarget) {
              return;
            }
            if (event.key === 'Enter' || event.key === ' ') {
              event.preventDefault();
              setExpanded(!expanded);
            }
          }}
          className={[
            'ov-wiki-dashboard__conflict-row',
            showConflictType && 'ov-wiki-dashboard__conflict-row--with-type',
            hasActions && 'ov-wiki-dashboard__conflict-row--with-actions',
          ]
            .filter(Boolean)
            .join(' ')}
        >
          <span
            className={`ov-wiki-dashboard__status ov-wiki-dashboard__status--${conflict.state}`}
          >
            <span className="ov-wiki-dashboard__status-label">
              <StatusIcon aria-hidden="true" width={14} height={14} />
              {fixed ? t.fixed : t.pendingLabel}
            </span>
            {!fixed && (
              <ChevronIcon
                className="ov-wiki-dashboard__expand-icon"
                aria-hidden="true"
              />
            )}
          </span>
          <span className="ov-wiki-dashboard__issue">
            <Tooltip content={conflict.description}>
              <span className="ov-wiki-dashboard__issue-title">
                {conflict.description}
              </span>
            </Tooltip>
            <Tooltip content={conflict.reason}>
              <span className="ov-wiki-dashboard__issue-reason">
                {conflict.reason}
              </span>
            </Tooltip>
            {fixed && (resolvedBy || conflict.fixPlan) ? (
              <span
                role="presentation"
                className="ov-wiki-dashboard__solution"
                onClick={(event) => event.stopPropagation()}
                onKeyDown={(event) => event.stopPropagation()}
              >
                {resolvedBy ? (
                  <WikiRepairDetails
                    conflict={conflict}
                    resolvedBy={resolvedBy}
                    labels={t}
                  />
                ) : (
                  `${t.solution}: ${conflict.fixPlan}`
                )}
              </span>
            ) : null}
          </span>
          <span className="ov-wiki-dashboard__row-details">
            {showConflictType && (
              <ConflictType conflict={conflict} labels={t} />
            )}
            <span
              className={`ov-wiki-dashboard__severity ov-wiki-dashboard__severity--${conflict.severity}`}
            >
              {t[conflict.severity]}
            </span>
            <span
              className="ov-wiki-dashboard__action-space"
              style={
                hasActions
                  ? { flexBasis: actionCount * 28 + (actionCount - 1) * 12 }
                  : undefined
              }
              aria-hidden="true"
            />
          </span>
        </div>
        {hasActions ? (
          <div className="ov-wiki-dashboard__actions">
            {fixed && (
              <WikiRepairHistory
                conflict={conflict}
                resolvedBy={resolvedBy}
                labels={t}
              />
            )}
            {hasFileAction ? (
              <WikiActionButton
                icon={<WikiEditIcon width={14} height={14} />}
                tooltip={
                  isEditAction
                    ? t.editConflict(conflict.description || conflict.id)
                    : t.open
                }
                onClick={fileAction ?? undefined}
              />
            ) : null}
            {actions.map(({ key, ...action }) => (
              <WikiActionButton key={key} {...action} />
            ))}
          </div>
        ) : null}
      </div>
      {!fixed && (
        <div id={id} hidden={!expanded} className="ov-wiki-dashboard__evidence">
          {details ?? (
            <dl>
              <dt>{t.reason}</dt>
              <dd>{conflict.reason || '—'}</dd>
              <dt>{t.occurred}</dt>
              <dd>
                <time
                  dateTime={new Date(conflict.beginTime * 1000).toISOString()}
                >
                  {new Date(conflict.beginTime * 1000).toISOString()}
                </time>
              </dd>
              <dt>{t.fixedAt}</dt>
              <dd>
                {conflict.fixTime === null ? (
                  '—'
                ) : (
                  <time
                    dateTime={new Date(conflict.fixTime * 1000).toISOString()}
                  >
                    {new Date(conflict.fixTime * 1000).toISOString()}
                  </time>
                )}
              </dd>
              <dt>{t.solution}</dt>
              <dd>{conflict.fixPlan || '—'}</dd>
              <dt>{t.evidence}</dt>
              <dd>{conflict.resolutionBasis || '—'}</dd>
            </dl>
          )}
        </div>
      )}
    </article>
  );
}
