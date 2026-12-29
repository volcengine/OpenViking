import type { Connection } from '#/features/admin/vikingbot/api'
import { createConnection } from '#/features/admin/vikingbot/api'
import {
  RuntimeUserSelect,
  useRuntimeUserSelection,
} from '#/features/admin/vikingbot/components/runtime-user-select'
import {
  AllowedSenders,
  parseSenders,
} from '#/features/admin/vikingbot/providers/dingtalk/allowed-senders'
import { Button } from '#/shared/ui/button'
import { Input } from '#/shared/ui/input'
import { useMutation } from '@tanstack/react-query'
import { ExternalLinkIcon, Loader2Icon } from 'lucide-react'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'

function stateOf(connection: Connection) {
  if (!connection.enabled) return 'paused'
  const { state } = connection.status
  return state === 'connected' || state === 'error' ? state : 'connecting'
}

export function DingTalkSetup({
  connection,
  onChange,
  onClose,
}: {
  connection?: Connection
  onChange: (connection: Connection) => void
  onClose: () => void
}) {
  const { t } = useTranslation('vikingbot')
  const [appKey, setAppKey] = useState('')
  const [secret, setSecret] = useState('')
  const [allowed, setAllowed] = useState('')
  const senders = parseSenders(allowed)
  const userSelection = useRuntimeUserSelection(!connection)
  const { selectedUser } = userSelection
  const mutation = useMutation({
    mutationFn: () =>
      createConnection({
        type: 'dingtalk',
        credentials: { app_id: appKey.trim(), app_secret: secret.trim() },
        user_id: selectedUser,
        settings: { allow_from: senders },
      }),
    onSuccess: (value) => {
      setSecret('')
      onChange(value)
    },
  })
  return (
    <section className="mx-auto w-full min-w-0 max-w-3xl space-y-6 px-6 py-8 sm:px-8">
      <div className="flex items-start justify-between gap-4">
        <div>
          <h2 className="text-xl font-semibold">{t('dingtalkSetup.title')}</h2>
          <p className="mt-2 text-sm text-muted-foreground">
            {t('dingtalkSetup.hint')}
          </p>
        </div>
        <Button variant="ghost" onClick={onClose}>
          {t('qr.close')}
        </Button>
      </div>
      <div className="space-y-6 rounded-xl border p-6 sm:p-8">
        {connection ? (
          <div className="space-y-3 text-sm leading-7">
            <p className="font-medium">{connection.bot_name}</p>
            <p role="status">{t(`state.${stateOf(connection)}`)}</p>
            <p>{t('associatedUser', { user: connection.identity_user })}</p>
            <p className="text-muted-foreground">
              {t('dingtalkSetup.connectedHint')}
            </p>
          </div>
        ) : (
          <>
            <label className="grid gap-3 text-sm">
              <span>{t('dingtalkSetup.appKey')}</span>
              <Input
                value={appKey}
                onChange={(event) => setAppKey(event.target.value)}
                autoComplete="off"
              />
            </label>
            <label className="grid gap-3 text-sm">
              <span>{t('dingtalkSetup.appSecret')}</span>
              <Input
                type="password"
                value={secret}
                onChange={(event) => setSecret(event.target.value)}
                autoComplete="new-password"
              />
            </label>
            <RuntimeUserSelect
              selection={userSelection}
              disabled={mutation.isPending}
            />
            <AllowedSenders
              value={allowed}
              onChange={setAllowed}
              disabled={mutation.isPending}
            />
          </>
        )}
        <details className="rounded-lg border p-4">
          <summary className="cursor-pointer text-sm font-medium">
            {t('dingtalkSetup.instructions')}
          </summary>
          <div className="mt-4 space-y-3 text-sm leading-7 text-muted-foreground">
            <p>{t('dingtalkSetup.stepBot')}</p>
            <p>{t('dingtalkSetup.stepPermissions')}</p>
            <p>{t('dingtalkSetup.stepPublish')}</p>
            <a
              className="inline-flex items-center gap-2 text-primary underline"
              href="https://open-dev.dingtalk.com"
              target="_blank"
              rel="noreferrer"
            >
              {t('dingtalkSetup.openPlatform')}
              <ExternalLinkIcon className="size-4" />
            </a>
          </div>
        </details>
        {mutation.error && (
          <p role="alert" className="text-sm text-destructive">
            {t('operationFailed')} {mutation.error.message}
          </p>
        )}
        {!connection && (
          <Button
            disabled={
              !appKey.trim() ||
              !secret.trim() ||
              !selectedUser ||
              !senders.length ||
              mutation.isPending
            }
            onClick={() => mutation.mutate()}
          >
            {mutation.isPending && (
              <Loader2Icon className="size-4 animate-spin" />
            )}
            {t('connect')}
          </Button>
        )}
      </div>
    </section>
  )
}
