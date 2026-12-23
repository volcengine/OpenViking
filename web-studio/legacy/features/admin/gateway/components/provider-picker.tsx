import { SlidersHorizontalIcon } from 'lucide-react'
import { useTranslation } from 'react-i18next'

import { cn } from '#legacy/shared/lib/utils'
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectLabel,
  SelectSeparator,
  SelectTrigger,
  SelectValue,
} from '#legacy/shared/ui/select'

import type { Provider } from '#legacy/features/admin/gateway/lib/provider-catalog'
import {
  PROVIDERS,
  localizedName,
  providerGroups,
  providerIconUrl,
} from '#legacy/features/admin/gateway/lib/provider-catalog'

/** Picker value of an endpoint that is not in the catalog. */
export const CUSTOM_PROVIDER = 'custom'

/** The provider's logo; decorative, so always shown next to its name. */
function ProviderIcon({ provider }: { provider: Provider }) {
  const { icon, icon_dark: iconDark } = provider
  return (
    <>
      <img
        src={providerIconUrl(icon)}
        alt=""
        className={cn('size-5 shrink-0', iconDark && 'dark:hidden')}
      />
      {iconDark ? (
        <img
          src={providerIconUrl(iconDark)}
          alt=""
          className="hidden size-5 shrink-0 dark:block"
        />
      ) : null}
    </>
  )
}

/** Logo and localized name of a catalog provider. */
export function ProviderName({
  provider,
  className,
}: {
  provider: Provider
  className?: string
}) {
  const { i18n } = useTranslation('gateway')
  const name = localizedName(provider.name, i18n.resolvedLanguage)
  return (
    <span className={cn('flex min-w-0 items-center gap-2', className)}>
      <ProviderIcon provider={provider} />
      <span className="truncate" title={name}>
        {name}
      </span>
    </span>
  )
}

function CustomName() {
  const { t } = useTranslation('gateway')
  return (
    <span className="flex min-w-0 items-center gap-2">
      <span className="flex size-5 shrink-0 items-center justify-center">
        <SlidersHorizontalIcon className="text-muted-foreground" />
      </span>
      {t('upstreams.form.provider.custom')}
    </span>
  )
}

/** Catalog providers by region, side by side when there is room, then Custom. */
export function ProviderPicker({
  id,
  value,
  disabled,
  onChange,
}: {
  id: string
  /** A catalog id, `CUSTOM_PROVIDER`, or null before anything is chosen. */
  value: string | null
  disabled?: boolean
  onChange: (value: string) => void
}) {
  const { t, i18n } = useTranslation('gateway')
  const selected = PROVIDERS.find((provider) => provider.id === value)
  return (
    <Select
      value={value}
      disabled={disabled}
      onValueChange={(next) => {
        if (next !== null && next !== value) onChange(next)
      }}
    >
      <SelectTrigger id={id} className="w-full sm:w-96">
        <SelectValue>
          {selected ? (
            <>
              <ProviderName provider={selected} />
              {/* A company's two sites can share one name. */}
              <span className="shrink-0 text-xs text-muted-foreground">
                {t(`upstreams.form.provider.regions.${selected.region}`)}
              </span>
            </>
          ) : value ? (
            <CustomName />
          ) : (
            <span className="text-muted-foreground">
              {t('upstreams.form.provider.placeholder')}
            </span>
          )}
        </SelectValue>
      </SelectTrigger>
      <SelectContent align="start" className="max-w-(--available-width)">
        <div className="grid sm:grid-cols-2 sm:gap-x-1">
          {providerGroups(i18n.resolvedLanguage).map(
            ({ region, providers }) => (
              <SelectGroup key={region}>
                <SelectLabel>
                  {t(`upstreams.form.provider.regions.${region}`)}
                </SelectLabel>
                {providers.map((provider) => (
                  <SelectItem key={provider.id} value={provider.id}>
                    <ProviderName provider={provider} />
                  </SelectItem>
                ))}
              </SelectGroup>
            ),
          )}
        </div>
        <SelectSeparator />
        <SelectItem value={CUSTOM_PROVIDER}>
          <span className="flex min-w-0 items-center gap-2">
            <CustomName />
            <span className="truncate text-xs text-muted-foreground">
              {t('upstreams.form.provider.customHint')}
            </span>
          </span>
        </SelectItem>
      </SelectContent>
    </Select>
  )
}
