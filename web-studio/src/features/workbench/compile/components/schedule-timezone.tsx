import { Combobox } from '@base-ui/react/combobox'
import { Check, ChevronDown } from 'lucide-react'
import { useTranslation } from 'react-i18next'

// Schedules saved without a zone always follow Shanghai time, regardless of the viewer.
export const DEFAULT_SCHEDULE_ZONE = 'Asia/Shanghai'

const zones = [
  'UTC',
  ...(typeof Intl.supportedValuesOf === 'function'
    ? Intl.supportedValuesOf('timeZone')
    : [DEFAULT_SCHEDULE_ZONE]),
]

/** Keep the saved IANA name selectable even when the browser lists only its canonical alias. */
export function ScheduleTimezone({
  value,
  onChange,
}: {
  value: string
  onChange: (zone: string) => void
}) {
  const { t } = useTranslation('compile')
  return (
    <div className="min-w-0 flex-[1_1_15rem] space-y-1 text-sm">
      <span className="block">{t('schedule.timezone')}</span>
      <Combobox.Root
        items={zones.includes(value) ? zones : [value, ...zones]}
        value={value}
        onValueChange={(zone) => {
          if (zone) onChange(zone)
        }}
        filter={(zone, query) =>
          zone
            .toLowerCase()
            .includes(query.trim().toLowerCase().replaceAll(' ', '_'))
        }
      >
        <Combobox.Trigger
          aria-label={t('schedule.timezone')}
          className="flex h-9 w-full items-center justify-between gap-2 rounded-md border border-input bg-background px-2.5 hover:bg-muted focus-visible:outline-2 focus-visible:outline-ring"
        >
          <span className="truncate">{value}</span>
          <ChevronDown className="size-4 shrink-0 text-muted-foreground" />
        </Combobox.Trigger>
        <Combobox.Portal>
          <Combobox.Positioner sideOffset={6} align="start" className="z-50">
            <Combobox.Popup className="flex max-h-(--available-height) w-(--anchor-width) min-w-64 max-w-[calc(100vw-2rem)] flex-col overflow-hidden rounded-lg bg-popover text-sm text-popover-foreground shadow-md ring-1 ring-border">
              <Combobox.Input
                aria-label={t('schedule.searchTimezone')}
                placeholder={t('schedule.searchTimezone')}
                className="h-10 shrink-0 border-b bg-transparent px-3 outline-none placeholder:text-muted-foreground"
              />
              <Combobox.Empty className="p-3 text-muted-foreground empty:hidden">
                {t('schedule.noTimezones')}
              </Combobox.Empty>
              <Combobox.List className="max-h-60 overflow-y-auto overscroll-contain p-1">
                {(zone: string) => (
                  <Combobox.Item
                    key={zone}
                    value={zone}
                    className="flex cursor-pointer items-center justify-between gap-1 rounded-md px-2 py-2 [overflow-wrap:anywhere] data-highlighted:bg-accent data-highlighted:text-accent-foreground"
                  >
                    {zone}
                    <Combobox.ItemIndicator>
                      <Check className="size-4" />
                    </Combobox.ItemIndicator>
                  </Combobox.Item>
                )}
              </Combobox.List>
            </Combobox.Popup>
          </Combobox.Positioner>
        </Combobox.Portal>
      </Combobox.Root>
    </div>
  )
}

/** Preserve the instant in UTC if the server knows a zone this browser cannot format. */
export function formatScheduleTime(
  date: Date,
  locale: string,
  timeZone: string,
) {
  try {
    return date.toLocaleString(locale, { timeZone })
  } catch (error) {
    if (!(error instanceof RangeError)) throw error
    return date.toISOString()
  }
}
