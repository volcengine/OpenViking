import { flushCredentialStorage } from '#legacy/features/connection/lib/credential-storage'
import { cn } from '#legacy/shared/lib/utils'
import { SparklesIcon } from 'lucide-react'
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
          className="size-4 shrink-0 text-primary"
        />
        <span className="flex-1">{label}</span>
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
          'inline-flex h-8 shrink-0 cursor-pointer items-center gap-1.5 rounded-full border border-border bg-background px-3 text-xs font-medium text-foreground shadow-xs outline-none transition-colors hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring',
          className,
        )}
        onClick={() => void handleSwitch()}
      >
        <SparklesIcon aria-hidden="true" className="size-3.5 shrink-0" />
        <span>{label}</span>
      </button>
    )
  }

  return (
    <button
      type="button"
      title={title}
      aria-label={label}
      data-testid="studio-ui-version-switch-next"
      className={cn(
        'inline-flex h-8 shrink-0 cursor-pointer items-center justify-center gap-1.5 rounded-full border border-border/80 bg-secondary/70 px-2.5 text-xs font-medium text-foreground outline-none transition-colors hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring',
        className,
      )}
      onClick={() => void handleSwitch()}
    >
      <SparklesIcon aria-hidden="true" className="size-3.5 shrink-0" />
      <span className="hidden sm:inline">{label}</span>
    </button>
  )
}
