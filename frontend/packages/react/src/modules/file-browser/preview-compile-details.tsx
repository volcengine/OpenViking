import { Tooltip, Button } from '@arco-design/web-react';
import { useCallback, useState } from 'react';
import {
  formatCompileWallClockTime,
  formatUtcOffsetLabel,
  resolveCompileScheduleWeekday,
  utcCompileScheduleToLocal,
} from '../../client/compile-schedule.js';
import type { OvClient, OvRequestOptions } from '../../client/types.js';

import ChevronIcon from '../../../../icons/svg/chevron-right.svg?react';
import { FolderIcon } from '../../icons/index.js';
import { readCompileConfig } from './preview-native.js';
import { useDashboardQuery } from '../../shared/dashboard/use-dashboard-query.js';
import { PreviewQueryState } from './preview-query-state.js';
import { PreviewCompileEdit } from './preview-compile-edit.js';
import type {
  CanEditCompileSkill,
  CompileConfig,
  PreviewWorkflowProps,
  RenderCompileSourcePicker,
} from './preview-workflow-types.js';

export type CompileField = 'from' | 'skill' | 'update_schedule' | 'instruction';
type Props = PreviewWorkflowProps & {
  canWrite: boolean;
  canEditCompileSkill?: CanEditCompileSkill;
  renderCompileSourcePicker?: RenderCompileSourcePicker;
  loadingText: string;
  retryText: string;
};

export function PreviewCompileDetails(props: Props & { compileName?: string }) {
  const query = useDashboardQuery(
    useCallback(
      (client: OvClient, options: OvRequestOptions) =>
        readCompileConfig(client, props.uri, options, props.compileName),
      [props.uri, props.compileName],
    ),
    props.requestOptions,
  );
  const [saved, setSaved] = useState<CompileConfig>();
  const [editing, setEditing] = useState<CompileField>();
  const config = saved ?? query.data;
  const compileName = config?.compile_name || props.compileName;
  const skillReadOnly =
    config && props.canEditCompileSkill?.(config.skill, compileName) === false;
  const canEditField =
    props.canWrite && !(editing === 'skill' && skillReadOnly);
  if (editing && !canEditField) {
    setEditing(undefined);
  }
  const { text } = props;
  const rule = config?.auto_update ? config.update_schedule : null;
  const localSchedule = rule
    ? utcCompileScheduleToLocal({
        frequency: rule.frequency,
        hour: rule.hour ?? 0,
        minute: rule.minute ?? 0,
        weekday:
          rule.frequency === 'weekly'
            ? resolveCompileScheduleWeekday(rule.weekday)
            : undefined,
      })
    : null;
  const time = localSchedule
    ? `${formatCompileWallClockTime(localSchedule.hour, localSchedule.minute)} (${formatUtcOffsetLabel()})`
    : '';
  const weekday =
    rule?.frequency === 'weekly' && localSchedule
      ? new Intl.DateTimeFormat(props.locale, {
          weekday: 'long',
          timeZone: 'UTC',
        }).format(
          new Date(
            Date.UTC(
              2024,
              0,
              resolveCompileScheduleWeekday(localSchedule.weekday),
            ),
          ),
        )
      : '';
  const row = (label: string, value: string, field?: CompileField) => (
    <div className="ov-compile-config__row">
      <span>{label}</span>
      <Tooltip
        trigger={field === 'update_schedule' ? 'hover' : ['hover', 'focus']}
        escToClose
        content={
          field === 'update_schedule' ? null : field === 'from' ? (
            <div className="ov-compile-config__paths">
              {config?.from.map((path) => (
                <div key={path}>{path}</div>
              ))}
            </div>
          ) : (
            value
          )
        }
      >
        {/* Read-only paths expose their full text on focus. */}
        <span
          className="ov-compile-config__value"
          tabIndex={
            field === 'update_schedule' || (field && props.canWrite)
              ? undefined
              : 0
          }
        >
          {field ? (
            <Button
              type="outline"
              className="ov-inline-button"
              disabled={!props.canWrite}
              aria-label={label}
              onClick={() => setEditing(field)}
            >
              {field === 'from' || field === 'skill' ? (
                <FolderIcon width={16} height={16} />
              ) : null}
              <span className="ov-compile-config__path">{value}</span>
              <ChevronIcon
                className="ov-compile-config__chevron"
                width={12}
                height={12}
                aria-hidden="true"
              />
            </Button>
          ) : (
            <span className="ov-compile-config__target">
              <FolderIcon width={16} height={16} />
              <span>{value}</span>
            </span>
          )}
        </span>
      </Tooltip>
    </div>
  );
  return (
    <>
      <PreviewQueryState
        query={query}
        text={{ ...text, loading: props.loadingText, retry: props.retryText }}
      />
      {config ? (
        <>
          {saved ? <p role="status">{text.saved}</p> : null}
          <div className="ov-compile-config__rows">
            {row(text.sources, config.from.join('、'), 'from')}
            {row(text.target, config.to)}
            {row(text.skill, config.skill, skillReadOnly ? undefined : 'skill')}
            {row(text.instruction, config.instruction || '—', 'instruction')}
            {row(
              text.schedule,
              rule
                ? [
                    rule.frequency === 'daily'
                      ? text.daily
                      : text.weeklySchedule(weekday),
                    time,
                  ].join(' ')
                : text.noSchedule,
              'update_schedule',
            )}
          </div>
          <p className="ov-compile-config__hint">{text.configurationHint}</p>
          {editing && canEditField ? (
            <PreviewCompileEdit
              {...props}
              initial={config}
              compileName={compileName}
              field={editing}
              onCancel={() => setEditing(undefined)}
              onSaved={(next) => {
                setSaved(next);
                setEditing(undefined);
                props.onUpdated();
              }}
            />
          ) : null}
        </>
      ) : null}
    </>
  );
}
