import { ConnectionSettingsPage } from '#legacy/features/connection/components/connection-settings-page'
import { GatewayConnectionSettings } from '#legacy/features/connection/components/gateway-connection-settings'
import { useAppConnection } from '#legacy/features/connection/hooks/use-app-connection'

export function ConnectionSettingsRoute() {
  const { isGatewayHost } = useAppConnection()
  return isGatewayHost ? (
    <GatewayConnectionSettings />
  ) : (
    <ConnectionSettingsPage />
  )
}
