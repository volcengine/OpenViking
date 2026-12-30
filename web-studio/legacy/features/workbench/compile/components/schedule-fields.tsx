import {
  DEFAULT_SCHEDULE_ZONE,
  ScheduleTimezone,
} from '#/features/workbench/compile/components/schedule-timezone'
import { getViewerTimezone } from '#legacy/features/workbench/home/lib/format'
import { CompileSelect } from '#legacy/features/workbench/compile/components/compile-select'
import type { UpdateSchedule } from '#legacy/features/workbench/compile/lib/api'
import { useTranslation } from 'react-i18next'

const timeParts = ['hour', 'minute'] as const

export const defaultSchedule: UpdateSchedule = {
  frequency: 'daily',
  hour: 9,
  minute: 0,
  timezone: getViewerTimezone(),
}

export function ScheduleFields({
  enabled,
  schedule,
  onEnabled,
  onChange,
  showToggle = true,
}: {
  showToggle?: boolean
  enabled: boolean
  schedule: UpdateSchedule
  onEnabled: (enabled: boolean) => void
  onChange: (schedule: UpdateSchedule) => void
}) {
  const { t } = useTranslation('compile')
  const { hour, minute, timezone } = schedule
  return (
    <section className={showToggle ? 'space-y-3 border-t pt-4' : 'space-y-3'}>
      {showToggle && (
        <label className="flex items-center gap-2 text-sm font-medium">
          <input
            type="checkbox"
            className="size-4 accent-primary"
            checked={enabled}
            onChange={(event) => onEnabled(event.target.checked)}
          />
          {t('schedule.enabled')}
        </label>
      )}
      {enabled && (
        <div className="flex flex-wrap items-end gap-4">
          <div className="space-y-1 text-sm">
            <span className="block">{t('schedule.frequency')}</span>
            <CompileSelect
              label={t('schedule.frequency')}
              className="min-w-24"
              value={schedule.frequency}
              options={[
                { value: 'daily', label: t('schedule.daily') },
                { value: 'weekly', label: t('schedule.weekly') },
              ]}
              onValueChange={(value) =>
                onChange(
                  value === 'weekly'
                    ? {
                        frequency: 'weekly',
                        weekday: 1,
                        hour,
                        minute,
                        timezone,
                      }
                    : { frequency: 'daily', hour, minute, timezone },
                )
              }
            />
          </div>
          {schedule.frequency === 'weekly' && (
            <div className="space-y-1 text-sm">
              <span className="block">{t('schedule.weekday')}</span>
              <CompileSelect
                label={t('schedule.weekday')}
                className="min-w-24"
                value={String(schedule.weekday)}
                options={Array.from({ length: 7 }, (_, index) => ({
                  value: String(index + 1),
                  label: t(`schedule.weekdays.${index + 1}`),
                }))}
                onValueChange={(value) =>
                  onChange({ ...schedule, weekday: Number(value) })
                }
              />
            </div>
          )}
          <fieldset className="m-0 space-y-1 border-0 p-0 text-sm">
            <legend>{t('schedule.time')}</legend>
            <div className="flex items-center gap-2">
              {timeParts.map((part) => (
                <CompileSelect
                  key={part}
                  label={t(`schedule.${part}`)}
                  className="min-w-18 tabular-nums"
                  value={String(schedule[part])}
                  options={Array.from(
                    { length: part === 'hour' ? 24 : 60 },
                    (_, value) => ({
                      value: String(value),
                      label: String(value).padStart(2, '0'),
                    }),
                  )}
                  onValueChange={(value) =>
                    onChange({ ...schedule, [part]: Number(value) })
                  }
                />
              ))}
            </div>
          </fieldset>
          <ScheduleTimezone
            value={timezone ?? DEFAULT_SCHEDULE_ZONE}
            onChange={(zone) => onChange({ ...schedule, timezone: zone })}
          />
        </div>
      )}
      <p className="text-xs text-muted-foreground">
        {t(enabled ? 'schedule.saveHint' : 'schedule.manualHint')}
      </p>
    </section>
  )
}
