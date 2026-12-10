import { useAppConnection } from '#/features/connection/hooks/use-app-connection'
import { createConnectionRoleProbeKey } from '#/features/connection/lib/connection-runtime'
import { copyTextToClipboard } from '#/shared/lib/clipboard'
import { Button } from '#/shared/ui/button'
import {
  Popover,
  PopoverContent,
  PopoverTitle,
  PopoverTrigger,
} from '#/shared/ui/popover'
import {
  CheckIcon,
  CopyIcon,
  EyeIcon,
  EyeOffIcon,
  KeyIcon,
  KeyRoundIcon,
} from 'lucide-react'
import * as React from 'react'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'

function maskKey(key: string) {
  return key.length > 12 ? `${key.slice(0, 4)}…${key.slice(-4)}` : '••••••••'
}

export function StudioApiKeyMenu({
  managementMode,
  isGatewayHost = false,
}: {
  managementMode: boolean
  isGatewayHost?: boolean
}) {
  const { t } = useTranslation('appShell')
  const { connection, connectionRole, serverMode } = useAppConnection()
  if (serverMode === 'dev' || serverMode === 'ldap' || serverMode === 'oidc') {
    return null
  }
  const titleKey =
    serverMode === 'trusted' ? 'apiKey.trustedTitle' : 'apiKey.title'
  const apiKey =
    managementMode || serverMode === 'trusted'
      ? connection.adminApiKey || (isGatewayHost ? connection.apiKey : '')
      : connection.apiKey
  const identityLabel = managementMode
    ? connectionRole === 'admin'
      ? t('apiKey.account')
      : t('apiKey.credentialType')
    : t('apiKey.userId')
  const identityValue = managementMode
    ? connectionRole === 'admin'
      ? connection.accountId
      : t(connectionRole === 'root' ? 'apiKey.root' : 'apiKey.management')
    : connection.userId
  return (
    <CredentialPopover
      key={`${managementMode}:${createConnectionRoleProbeKey(connection, serverMode)}`}
      apiKey={apiKey}
      title={t(titleKey)}
      managementMode={managementMode}
      identityLabel={identityLabel}
      identityValue={identityValue}
      credentialLabel={
        serverMode === 'trusted' ? t('apiKey.trusted') : undefined
      }
    />
  )
}

function CredentialPopover({
  apiKey,
  title,
  managementMode,
  identityLabel,
  identityValue,
  credentialLabel,
}: {
  apiKey: string
  title: string
  managementMode: boolean
  identityLabel: string
  identityValue: string
  credentialLabel?: string
}) {
  const { t } = useTranslation('appShell')
  const [open, setOpen] = React.useState(false)
  const [visible, setVisible] = React.useState(false)
  const [copied, setCopied] = React.useState(false)
  function changeOpen(next: boolean) {
    setOpen(next)
    setVisible(false)
    setCopied(false)
  }
  async function copy() {
    try {
      await copyTextToClipboard(apiKey)
      setCopied(true)
      toast.success(t('settings:toast.copied'))
    } catch {
      toast.error(t('settings:toast.copyFailed'))
    }
  }
  return (
    <Popover open={open} onOpenChange={changeOpen}>
      <PopoverTrigger
        aria-label={title}
        className={`inline-flex items-center justify-center px-2 text-sm font-medium outline-none hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring data-popup-open:bg-muted ${managementMode ? 'h-9 gap-2 rounded-md sm:px-2.5' : 'h-7 gap-1 rounded-full text-xs'}`}
      >
        {managementMode ? (
          <KeyRoundIcon className="size-4" />
        ) : (
          <KeyIcon className="size-4 text-foreground/80" />
        )}
        <span className="hidden sm:inline">{title}</span>
      </PopoverTrigger>
      <PopoverContent
        align="end"
        sideOffset={10}
        className="w-[min(25rem,calc(100vw-1.5rem))] gap-5 rounded-xl p-5 shadow-lg"
      >
        <PopoverTitle className="text-lg font-semibold">{title}</PopoverTitle>
        <dl className="flex min-w-0 flex-col gap-5">
          <div className="space-y-1.5">
            <dt className="text-xs text-muted-foreground">{identityLabel}</dt>
            <dd className="break-all text-sm font-medium">
              {identityValue || t('apiKey.unset')}
            </dd>
          </div>
          <div className="space-y-1.5">
            <dt className="text-xs text-muted-foreground">
              {credentialLabel || t('apiKey.title')}
            </dt>
            <dd className="flex min-w-0 items-end justify-between gap-3">
              {apiKey ? (
                <>
                  <code className="min-w-0 flex-1 break-all font-mono text-sm leading-8">
                    {visible ? apiKey : maskKey(apiKey)}
                  </code>
                  <div className="flex shrink-0 items-center gap-1">
                    <Button
                      variant="ghost"
                      size="icon-sm"
                      aria-label={t(visible ? 'apiKey.hide' : 'apiKey.show')}
                      title={t(visible ? 'apiKey.hide' : 'apiKey.show')}
                      aria-pressed={visible}
                      onClick={() => setVisible((value) => !value)}
                    >
                      {visible ? (
                        <EyeOffIcon className="size-4" />
                      ) : (
                        <EyeIcon className="size-4" />
                      )}
                    </Button>
                    <Button
                      variant="ghost"
                      size="icon-sm"
                      aria-label={t('apiKey.copy')}
                      title={t(copied ? 'apiKey.copied' : 'apiKey.copy')}
                      onClick={() => void copy()}
                    >
                      {copied ? (
                        <CheckIcon className="size-4 text-emerald-600 dark:text-emerald-400" />
                      ) : (
                        <CopyIcon className="size-4" />
                      )}
                    </Button>
                  </div>
                </>
              ) : (
                <span className="text-sm text-muted-foreground">
                  {t('apiKey.empty')}
                </span>
              )}
            </dd>
          </div>
        </dl>
      </PopoverContent>
    </Popover>
  )
}
