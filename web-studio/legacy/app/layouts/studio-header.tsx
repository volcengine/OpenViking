import { StudioApiKeyMenu } from '#legacy/features/connection/components/studio-api-key-menu'
import { StudioModeSwitch } from '#legacy/features/connection/components/studio-mode-switch'
import { StudioScopeSwitcher } from '#legacy/features/connection/components/studio-scope-switcher'
import { StudioSettingsMenu } from '#legacy/features/connection/components/studio-settings-menu'
import { StudioUiVersionSwitch } from '#legacy/features/connection/components/studio-ui-version-switch'
import { useAppConnection } from '#legacy/features/connection/hooks/use-app-connection'
import { hasStudioAccountScope } from '#legacy/features/connection/lib/studio-mode'
import brandLockupDark from '#legacy/assets/brand-lockup-dark.svg'
import brandLockupLight from '#legacy/assets/brand-lockup-light.svg'
import { OpenVikingMark } from '#legacy/shared/components/openviking-mark'
import { resolveConfiguredServiceProvider } from '#legacy/shared/lib/studio-service'
import { SidebarTrigger } from '#legacy/shared/ui/sidebar'
import { Link, useRouterState } from '@tanstack/react-router'
import { useTranslation } from 'react-i18next'

export function StudioHeader({
  managementMode,
  canManage,
  isGatewayHost,
  settingsPath,
}: {
  managementMode: boolean
  canManage: boolean
  isGatewayHost: boolean
  settingsPath: '/settings' | '/admin/settings'
}) {
  const { t } = useTranslation('appShell')
  const pathname = useRouterState({
    select: (state) => state.location.pathname,
  })
  const showAccountScope = hasStudioAccountScope(pathname)
  const { connection, identityScopeKey } = useAppConnection()
  const showManagementEntry =
    !isGatewayHost &&
    (canManage ||
      resolveConfiguredServiceProvider(
        connection.baseUrl,
        connection.serviceSelection,
      ) === 'opensource')
  return (
    <header className="z-20 flex h-14 shrink-0 items-center justify-between gap-2 border-b border-border/70 bg-background px-3 sm:gap-4 sm:px-4 lg:grid lg:grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)]">
      <div className="flex min-w-0 items-center gap-2 sm:gap-4 lg:justify-self-start">
        <SidebarTrigger className="shrink-0 md:hidden" />
        <Link
          to={managementMode ? '/admin' : '/'}
          aria-label={t('studioSettings.brand')}
          className="flex shrink-0 items-center gap-1.5 rounded-md outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <OpenVikingMark className="size-8 sm:size-9 lg:hidden" />
          <img
            src={brandLockupLight}
            alt=""
            aria-hidden="true"
            className="hidden h-7 w-auto lg:block dark:lg:hidden"
          />
          <img
            src={brandLockupDark}
            alt=""
            aria-hidden="true"
            className="hidden h-7 w-auto dark:lg:block"
          />
        </Link>
        <div className="hidden h-5 w-px bg-border/70 sm:block" />
        <StudioScopeSwitcher
          key={`${identityScopeKey}:${managementMode}:${showAccountScope}`}
          settingsPath={settingsPath}
          managementMode={managementMode}
          showAccountScope={showAccountScope}
        />
      </div>
      <div className="flex shrink-0 items-center justify-center lg:justify-self-center">
        <StudioUiVersionSwitch />
      </div>
      <div className="flex shrink-0 items-center gap-1.5 sm:gap-3 lg:justify-self-end">
        {managementMode ? (
          <span className="hidden rounded-md bg-muted/60 px-2 py-1 text-xs text-muted-foreground xl:inline">
            {t('modes.management')}
          </span>
        ) : null}
        {showManagementEntry ? (
          <StudioModeSwitch
            key={`${identityScopeKey}:${managementMode}`}
            managementMode={managementMode}
            canManage={canManage}
          />
        ) : null}
        <StudioApiKeyMenu
          managementMode={managementMode}
          isGatewayHost={isGatewayHost}
        />
        <div aria-hidden="true" className="mx-0.5 h-5 w-px bg-border/70" />
        <StudioSettingsMenu
          key={`${connection.baseUrl}:${connection.accountId}`}
          canManage={canManage && !isGatewayHost}
          managementMode={managementMode}
        />
      </div>
    </header>
  )
}
