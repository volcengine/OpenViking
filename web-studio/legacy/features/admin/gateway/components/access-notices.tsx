import { CodeBlock } from '#legacy/features/admin/gateway/components/code-block'
import { DocsLink } from '#legacy/features/admin/gateway/components/docs-link'
import { Notice } from '#legacy/features/admin/gateway/components/notice'
import { requestManagementUnlock } from '#legacy/features/admin/gateway/lib/management-key'
import { useGateway } from '#legacy/features/admin/gateway/lib/use-gateway'
import { Button } from '#legacy/shared/ui/button'
import { useTranslation } from 'react-i18next'

const GENERATE_KEY_COMMAND = 'openssl rand -base64 32'

export function ManagementUnlockButton() {
  const { t } = useTranslation('gateway')
  return (
    <Button
      type="button"
      size="sm"
      variant="outline"
      onClick={requestManagementUnlock}
    >
      {t('management.title')}
    </Button>
  )
}

export function AccessNotices({ objectsTab }: { objectsTab: boolean }) {
  const { t } = useTranslation('gateway')
  const { access, readOnly } = useGateway()
  return (
    <>
      {access?.warnings.includes('management_key_not_configured') ? (
        <Notice tone="warning" title={t('management.notConfiguredTitle')}>
          <p>
            {t('management.notConfiguredDescription')}{' '}
            <DocsLink section="studioAccess" variant="text" />
          </p>
          <CodeBlock
            code={`OPENVIKING_GATEWAY_MANAGEMENT_KEY=${t('management.keyPlaceholder')}`}
            label={t('unavailable.environment')}
          />
          <p>
            {t('management.generate')} <code>{GENERATE_KEY_COMMAND}</code>
          </p>
        </Notice>
      ) : null}
      {objectsTab && access?.managed ? (
        readOnly ? (
          <Notice tone="info" action={<ManagementUnlockButton />}>
            <p>
              {t('management.readOnly')}{' '}
              <DocsLink section="studioAccess" variant="text" />
            </p>
            {['admin', 'root'].includes(access.role) ? (
              <p>{t('management.adminReadOnly')}</p>
            ) : null}
          </Notice>
        ) : (
          <Notice tone="info">{t('management.shared')}</Notice>
        )
      ) : null}
    </>
  )
}
