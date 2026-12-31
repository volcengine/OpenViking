import { showErrorToast } from '#legacy/shared/lib/error-toast'
import {
  CheckIcon,
  CopyIcon,
  KeyRoundIcon,
  LoaderCircleIcon,
} from 'lucide-react'
import * as React from 'react'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'

import { useAppConnection } from '#legacy/features/connection/hooks/use-app-connection'
import { flushCredentialStorage } from '#legacy/features/connection/lib/credential-storage'
import { useNavigate } from '@tanstack/react-router'
import { copyTextToClipboard } from '#legacy/shared/lib/clipboard'
import { Badge } from '#legacy/shared/ui/badge'
import { Button } from '#legacy/shared/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '#legacy/shared/ui/dialog'

export function GeneratedCredentialDialog() {
  const navigate = useNavigate()
  const { t } = useTranslation('settings')
  const {
    clearGeneratedCredential,
    connection,
    generatedCredential,
    switchIdentity,
  } = useAppConnection()
  const [isSwitching, setIsSwitching] = React.useState(false)

  if (!generatedCredential?.apiKey) {
    return null
  }
  const credential = generatedCredential

  const accountId = generatedCredential.accountId || connection.accountId
  const userId = generatedCredential.userId || connection.userId
  // Without a data key, the selected Account and User are only a management scope.
  const isOwnUser =
    Boolean(connection.apiKey) &&
    accountId === connection.accountId &&
    userId === connection.userId
  const isActiveKey = isOwnUser && credential.apiKey === connection.apiKey

  async function copyKey(): Promise<void> {
    try {
      await copyTextToClipboard(credential.apiKey)
      toast.success(t('toast.copied'))
    } catch {
      toast.error(t('toast.copyFailed'))
    }
  }

  async function useIdentity(): Promise<void> {
    setIsSwitching(true)
    try {
      await switchIdentity({
        accountId,
        allowLegacyIdentityFallback: true,
        apiKey: credential.apiKey,
        userId,
        preserveProfile: true,
      })
      await flushCredentialStorage()
      clearGeneratedCredential()
      if (!isOwnUser) await navigate({ to: '/home' })
    } catch (error) {
      showErrorToast(error)
    } finally {
      setIsSwitching(false)
    }
  }

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !isSwitching) {
          clearGeneratedCredential()
        }
      }}
    >
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{t('keyResult.title')}</DialogTitle>
          <DialogDescription>
            {t('keyResult.description', { account: accountId, user: userId })}
          </DialogDescription>
        </DialogHeader>
        <div className="grid gap-3 py-4">
          <div className="rounded-md border bg-muted/30 px-3 py-2 text-sm text-muted-foreground">
            {accountId} / {userId}
          </div>
          <code className="break-all rounded-md border bg-background p-3 font-mono text-sm">
            {generatedCredential.apiKey}
          </code>
        </div>
        <DialogFooter>
          <Button
            type="button"
            variant={isOwnUser && !isActiveKey ? 'outline' : 'default'}
            onClick={() => void copyKey()}
          >
            <CopyIcon />
            {t('actions.copy')}
          </Button>
          {isActiveKey ? (
            <Badge variant="secondary" className="h-9 gap-1.5 px-3 font-normal">
              <CheckIcon />
              {t('actions.currentIdentity')}
            </Badge>
          ) : isOwnUser ? (
            <Button
              type="button"
              disabled={isSwitching}
              onClick={() => void useIdentity()}
            >
              {isSwitching ? (
                <LoaderCircleIcon className="animate-spin" />
              ) : (
                <KeyRoundIcon />
              )}
              {t('keyResult.useNewKey')}
            </Button>
          ) : null}
          <Button
            type="button"
            variant="ghost"
            disabled={isSwitching}
            onClick={clearGeneratedCredential}
          >
            {t('keyResult.dismiss')}
          </Button>
        </DialogFooter>
        {isOwnUser ? null : (
          <Button
            type="button"
            variant="link"
            size="xs"
            className="h-auto justify-self-end p-0 text-right font-normal whitespace-normal text-muted-foreground"
            disabled={isSwitching}
            onClick={() => void useIdentity()}
          >
            {isSwitching ? <LoaderCircleIcon className="animate-spin" /> : null}
            {t('keyResult.signInAs', { user: userId })}
          </Button>
        )}
      </DialogContent>
    </Dialog>
  )
}
