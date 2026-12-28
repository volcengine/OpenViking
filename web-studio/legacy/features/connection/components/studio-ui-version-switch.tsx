import { flushCredentialStorage } from '#legacy/features/connection/lib/credential-storage'
import { cn } from '#legacy/shared/lib/utils'
import { ArrowRightIcon, SparklesIcon } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { switchStudioUiVersion } from '../../../../src/shared/lib/studio-ui-version'

export function StudioUiVersionSwitch({
  variant = 'header',
  className,
  onBeforeSwitch,
  navigate,
}: {
  variant?: 'header' | 'menu' | 'setup'
  className?: string
  onBeforeSwitch?: () => void
  navigate?: (url: string) => void
}) {
  const { t } = useTranslation('appShell')
  const label = t('studioSettings.tryNewUi')
  const title = t('studioSettings.tryNewUiTitle')
  const badge = t('studioSettings.tryNewUiBadge')
  const announcement = t('studioSettings.tryNewUiAnnouncement')

  async function handleSwitch() {
    onBeforeSwitch?.()
    try {
      await flushCredentialStorage()
    } catch {
      // Navigate even if credential storage has no pending writes or fails.
    }
    switchStudioUiVersion('next', undefined, navigate)
  }

  if (variant === 'menu') {
    return (
      <button
        type="button"
        title={title}
        data-testid="studio-ui-version-switch-next-menu"
        className={cn(
          'flex min-h-10 w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left text-sm outline-none transition-colors hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring',
          className,
        )}
        onClick={() => void handleSwitch()}
      >
        <SparklesIcon
          aria-hidden="true"
          className="size-4 shrink-0 text-indigo-600 dark:text-indigo-400"
        />
        <span className="flex-1">{label}</span>
        <span className="rounded-full bg-indigo-500/12 px-1.5 py-0.5 text-[10px] font-semibold tracking-wider text-indigo-600 uppercase dark:bg-indigo-400/15 dark:text-indigo-300">
          {badge}
        </span>
      </button>
    )
  }

  if (variant === 'setup') {
    return (
      <button
        type="button"
        title={title}
        aria-label={label}
        data-testid="studio-ui-version-switch-next-setup"
        className={cn(
          'group inline-flex h-8 shrink-0 cursor-pointer items-center gap-1.5 rounded-full border border-indigo-500/20 bg-indigo-500/[0.06] pl-1.5 pr-2.5 text-xs font-medium text-indigo-600 outline-none transition-all duration-150 hover:border-indigo-500/35 hover:bg-indigo-500/[0.11] focus-visible:ring-2 focus-visible:ring-indigo-500/40 dark:border-indigo-400/25 dark:bg-indigo-500/[0.12] dark:text-indigo-300 dark:hover:border-indigo-400/45 dark:hover:bg-indigo-500/[0.18]',
          className,
        )}
        onClick={() => void handleSwitch()}
      >
        <span className="inline-flex h-[18px] items-center rounded-full bg-indigo-600 px-1.5 text-[10px] font-semibold tracking-wider text-white uppercase dark:bg-indigo-500">
          {badge}
        </span>
        <span>{label}</span>
        <ArrowRightIcon
          aria-hidden="true"
          className="size-3.5 shrink-0 transition-transform duration-150 group-hover:translate-x-0.5"
        />
      </button>
    )
  }

  return (
    <button
      type="button"
      title={title}
      aria-label={`${announcement} · ${label}`}
      data-testid="studio-ui-version-switch-next"
      className={cn(
        'group inline-flex h-8 shrink-0 cursor-pointer items-center gap-1.5 rounded-full border border-indigo-500/20 bg-indigo-500/[0.06] pl-1.5 pr-2.5 text-xs outline-none transition-all duration-150 hover:border-indigo-500/35 hover:bg-indigo-500/[0.11] focus-visible:ring-2 focus-visible:ring-indigo-500/40 dark:border-indigo-400/25 dark:bg-indigo-500/[0.12] dark:hover:border-indigo-400/45 dark:hover:bg-indigo-500/[0.18]',
        className,
      )}
      onClick={() => void handleSwitch()}
    >
      <span className="inline-flex h-[18px] items-center rounded-full bg-indigo-600 px-1.5 text-[10px] font-semibold tracking-wider text-white uppercase dark:bg-indigo-500">
        {badge}
      </span>
      <span className="hidden text-muted-foreground xl:inline dark:text-zinc-300/90">
        {announcement}
      </span>
      <span
        aria-hidden="true"
        className="hidden text-indigo-400/70 xl:inline dark:text-indigo-300/50"
      >
        ·
      </span>
      <span className="hidden font-medium text-indigo-600 transition-colors group-hover:text-indigo-700 sm:inline dark:text-indigo-300 dark:group-hover:text-indigo-200">
        {label}
      </span>
      <ArrowRightIcon
        aria-hidden="true"
        className="size-3.5 shrink-0 text-indigo-500 transition-transform duration-150 group-hover:translate-x-0.5 dark:text-indigo-300"
      />
    </button>
  )
}
