import type { Connection } from '#/features/admin/vikingbot/api'
import { updateConnectionSettings } from '#/features/admin/vikingbot/api'
import { Button } from '#/shared/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from '#/shared/ui/dialog'
import { Textarea } from '#/shared/ui/textarea'
import { useMutation } from '@tanstack/react-query'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'

export function parseSenders(value: string) {
  return [...new Set(value.split(/[\s,，]+/).filter(Boolean))]
}

export function AllowedSenders({
  value,
  onChange,
  disabled = false,
}: {
  value: string
  onChange: (value: string) => void
  disabled?: boolean
}) {
  const { t } = useTranslation('vikingbot')
  return (
    <div className="space-y-2">
      <label className="grid gap-3 text-sm">
        <span>{t('dingtalkSetup.allowedSenders')}</span>
        <Textarea
          value={value}
          disabled={disabled}
          onChange={(event) => onChange(event.target.value)}
        />
      </label>
      <p className="text-xs leading-6 text-muted-foreground">
        {t('dingtalkSetup.allowedSendersHint')}
      </p>
    </div>
  )
}

export function AllowedSendersSettings({
  connection,
  onSaved,
}: {
  connection: Connection
  onSaved: () => void
}) {
  const { t } = useTranslation('vikingbot')
  const saved = ((connection.settings?.allow_from ?? []) as string[]).join('\n')
  const [value, setValue] = useState(saved)
  const [open, setOpen] = useState(false)
  const senders = parseSenders(value)
  const mutation = useMutation({
    mutationFn: () =>
      updateConnectionSettings(connection, { allow_from: senders }),
    onSuccess: () => {
      setOpen(false)
      onSaved()
    },
  })
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (mutation.isPending) return
        setValue(saved)
        mutation.reset()
        setOpen(next)
      }}
    >
      <DialogTrigger render={<Button variant="ghost" />}>
        {t('dingtalkSetup.allowedSenders')}
      </DialogTrigger>
      <DialogContent showCloseButton={!mutation.isPending}>
        <DialogHeader>
          <DialogTitle>{t('dingtalkSetup.allowedSenders')}</DialogTitle>
          <DialogDescription>{connection.bot_name}</DialogDescription>
        </DialogHeader>
        <AllowedSenders
          value={value}
          onChange={setValue}
          disabled={mutation.isPending}
        />
        {mutation.error && (
          <p role="alert" className="text-sm text-destructive">
            {t('operationFailed')} {mutation.error.message}
          </p>
        )}
        <DialogFooter>
          <Button
            variant="outline"
            disabled={mutation.isPending}
            onClick={() => setOpen(false)}
          >
            {t('cancelEdit')}
          </Button>
          <Button
            disabled={
              !senders.length ||
              senders.join('\n') === saved ||
              mutation.isPending
            }
            onClick={() => mutation.mutate()}
          >
            {t('dingtalkSetup.saveSenders')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
