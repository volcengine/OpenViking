import { flushCredentialStorage } from '#/features/connection/lib/credential-storage'
import { switchStudioUiVersion } from '#/shared/lib/studio-ui-version'
import { cn } from '#/shared/lib/utils'
import { RotateCcwIcon } from 'lucide-react'
import { useTranslation } from 'react-i18next'

export function StudioUiVersionSwitch({
  variant = 'header',
  managementMode = false,
  className,
  onBeforeSwitch,
  navigate,
}: {
  variant?: 'header' | 'menu' | 'setup'
  managementMode?: boolean
  className?: string
  onBeforeSwitch?: () => void
  navigate?: (url: string) => void
}) {
  const { t } = useTranslation('appShell')
  const label = t('studioSettings.switchToLegacy')
  const title = t('studioSettings.switchToLegacyTitle')

  async function handleSwitch() {
    onBeforeSwitch?.()
    try {
      await flushCredentialStorage()
    } catch {
      // Navigate even if credential storage has no pending writes or fails.
    }
    switchStudioUiVersion('legacy', undefined, navigate)
  }

  if (variant === 'menu') {
    return (
      <button
        type="button"
        title={title}
        data-testid="studio-ui-version-switch-legacy-menu"
        className={cn(
          'flex min-h-11 w-full items-center gap-3 rounded-lg px-3 py-2 text-left text-sm outline-none transition-colors hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring',
          className,
        )}
        onClick={() => void handleSwitch()}
      >
        <RotateCcwIcon
          aria-hidden="true"
          className="size-4 shrink-0 text-muted-foreground"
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
        data-testid="studio-ui-version-switch-legacy-setup"
        className={cn('setup-version-switch', className)}
        onClick={() => void handleSwitch()}
      >
        <RotateCcwIcon aria-hidden="true" className="size-3.5 shrink-0" />
        <span>{label}</span>
      </button>
    )
  }

  return (
    <button
      type="button"
      title={title}
      aria-label={label}
      data-testid="studio-ui-version-switch-legacy"
      className={cn(
        'inline-flex shrink-0 cursor-pointer items-center justify-center gap-1.5 border border-border/70 bg-background/80 text-xs font-medium text-foreground/80 outline-none transition-colors hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring',
        managementMode
          ? 'h-8 rounded-md px-2 sm:px-2.5'
          : 'h-7 rounded-full px-2 sm:px-2.5',
        className,
      )}
      onClick={() => void handleSwitch()}
    >
      <RotateCcwIcon aria-hidden="true" className="size-3.5 shrink-0" />
      <span className="hidden sm:inline">{label}</span>
    </button>
  )
}
