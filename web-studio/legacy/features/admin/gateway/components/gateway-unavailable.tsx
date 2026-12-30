import { CodeBlock } from '#legacy/features/admin/gateway/components/code-block'
import { CodeText } from '#legacy/features/admin/gateway/components/connect-text'
import { DocsLink } from '#legacy/features/admin/gateway/components/docs-link'
import { EnableGatewayCard } from '#legacy/features/admin/gateway/components/gateway-enable'
import { SetupCard } from '#legacy/features/admin/gateway/components/setup-card'
import type { GatewayError } from '#legacy/features/admin/gateway/lib/api'
import { gatewayErrorMessage } from '#legacy/features/admin/gateway/lib/localize'
import { useAppConnection } from '#legacy/features/connection/hooks/use-app-connection'
import { Button } from '#legacy/shared/ui/button'
import { Link } from '@tanstack/react-router'
import { KeyRoundIcon, RefreshCwIcon } from 'lucide-react'
import { useTranslation } from 'react-i18next'

const CONFIG_FILE = 'ov.conf'

export function GatewayConnect({ invalid = false }: { invalid?: boolean }) {
  const { t } = useTranslation('gateway')
  return (
    <SetupCard
      title={t(invalid ? 'access.invalid' : 'access.title')}
      description={t(
        invalid ? 'access.invalidDescription' : 'access.description',
      )}
      actions={
        <Button nativeButton={false} render={<Link to="/settings" />}>
          <KeyRoundIcon />
          {t('access.action')}
        </Button>
      }
    />
  )
}

export function GatewayUnavailable({
  error,
  onRetry,
  checkAccess,
  retrying = false,
}: {
  error: GatewayError
  onRetry: () => void
  /** Asks for /access again; resolves true when the gateway answers. */
  checkAccess: () => Promise<boolean>
  retrying?: boolean
}) {
  const { t } = useTranslation('gateway')
  const { connectionRole, serverMode, openvikingUrl, isGatewayHost } =
    useAppConnection()
  const isRoot = serverMode === 'dev' || connectionRole === 'root'
  // On an OpenViking server only root can change ov.conf; a standalone
  // gateway host keeps showing the instructions to its admins as well.
  const canConfigure = isRoot || (isGatewayHost && connectionRole === 'admin')
  const retry = (
    <Button variant="outline" size="sm" disabled={retrying} onClick={onRetry}>
      <RefreshCwIcon className={retrying ? 'animate-spin' : undefined} />
      {t('actions.retry')}
    </Button>
  )
  // For the cards that ask whoever runs the server to change something.
  const fix = (
    <>
      {retry}
      <DocsLink section="setupCard">{t('docs.troubleshoot')}</DocsLink>
    </>
  )
  if (error.status === 401 && error.reason !== 'management_key_invalid')
    return <GatewayConnect invalid />
  if (error.reason === 'not_enabled' || error.status === 404) {
    if (!canConfigure)
      return (
        <SetupCard
          title={t('unavailable.notEnabled.title')}
          description={t('unavailable.contact')}
          actions={retry}
        />
      )
    const instructions = (
      <SetupCard
        title={t('unavailable.notEnabled.title')}
        description={t('unavailable.notEnabled.description')}
        actions={
          <>
            {retry}
            <DocsLink section="enableGateway" />
          </>
        }
      >
        <CodeBlock
          label={t('unavailable.terminal')}
          code="openviking-server init"
        />
        {serverMode === 'dev' ? (
          <CodeBlock
            label={CONFIG_FILE}
            code={'{"gateway":{"enabled":true}}'}
          />
        ) : (
          <>
            <CodeBlock
              label={CONFIG_FILE}
              code={`{"gateway":{"enabled":true,"management_key":"${t('management.keyPlaceholder')}"}}`}
            />
            <p className="text-sm leading-6 text-muted-foreground">
              <CodeText text={t('unavailable.managementKey')} />
            </p>
          </>
        )}
      </SetupCard>
    )
    // Studio edits ov.conf through the admin API, which needs a root key.
    if (isGatewayHost || serverMode !== 'api_key') return instructions
    return (
      <EnableGatewayCard
        retry={retry}
        retrying={retrying}
        onOpenGateway={checkAccess}
        fallback={instructions}
      />
    )
  }
  if (error.reason === 'trusted_mode_unsupported')
    return (
      <SetupCard
        title={t('unavailable.trusted.title')}
        description={t('unavailable.trusted.description')}
        actions={fix}
      >
        <CodeBlock
          label={CONFIG_FILE}
          code={'{"server":{"auth_mode":"api_key"}}'}
        />
      </SetupCard>
    )
  // Only a standalone gateway has an OpenViking URL and gateway.conf to fix.
  if (error.reason === 'openviking_unreachable' && isGatewayHost)
    return (
      <SetupCard
        title={t('unavailable.openvikingUnreachable.title', {
          url: openvikingUrl,
        })}
        description={t('unavailable.openvikingUnreachable.description')}
        actions={fix}
      />
    )
  return (
    <SetupCard
      title={t('unavailable.failed.title')}
      description={gatewayErrorMessage(t, error)}
      actions={fix}
    />
  )
}
