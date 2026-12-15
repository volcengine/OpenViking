import { PlusIcon, Trash2Icon } from 'lucide-react'
import * as React from 'react'
import { useTranslation } from 'react-i18next'

import { NumberInput } from '#legacy/features/admin/gateway/components/number-input'
import { useReadOnly } from '#legacy/features/admin/gateway/components/read-only'
import type { ModelPrice } from '#legacy/features/admin/gateway/lib/api'
import { PLAIN_INPUT_PROPS } from '#legacy/shared/lib/form-input'
import { Button } from '#legacy/shared/ui/button'
import { Input } from '#legacy/shared/ui/input'

type Row = { id: number; model: string; price: ModelPrice }
type Props = {
  value: Record<string, ModelPrice>
  onChange: (value: Record<string, ModelPrice>) => void
  disabled?: boolean
  'aria-invalid'?: boolean
}

const PRICE_FIELDS = ['input', 'cache_read', 'cache_write', 'output'] as const
let nextRowId = 0
const toRows = (value: Props['value']): Row[] =>
  Object.entries(value).map(([model, price]) => ({
    id: nextRowId++,
    model,
    price,
  }))

/** Optional cache rates stay blank and use the input rate when estimating. */
export function PriceEditor(props: Props) {
  const { t } = useTranslation('gateway')
  const readOnly = useReadOnly()
  const disabled = props.disabled || readOnly
  const [rows, setRows] = React.useState(() => toRows(props.value))
  const [synced, setSynced] = React.useState(props.value)
  if (props.value !== synced) {
    setSynced(props.value)
    setRows(toRows(props.value))
  }

  function update(next: Row[]) {
    setRows(next)
    // Keep unnamed rows in the draft so validation catches them before save.
    const value = Object.fromEntries(
      next.map((row) => [row.model.trim(), row.price]),
    )
    setSynced(value)
    props.onChange(value)
  }

  function change(id: number, patch: Partial<Row>) {
    update(rows.map((row) => (row.id === id ? { ...row, ...patch } : row)))
  }

  const lastIndex = new Map(rows.map((row, index) => [row.model.trim(), index]))
  return (
    <div className="grid gap-3">
      {rows.map((row, index) => (
        <div key={row.id} className="grid gap-2 rounded-md border p-3">
          <div className="flex items-center gap-2">
            <Input
              {...PLAIN_INPUT_PROPS}
              disabled={disabled}
              value={row.model}
              className="font-mono"
              aria-label={t('upstreams.form.prices.model')}
              placeholder={t('upstreams.form.prices.model')}
              aria-invalid={props['aria-invalid']}
              onChange={(event) =>
                change(row.id, { model: event.target.value })
              }
            />
            {!readOnly ? (
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                disabled={disabled}
                aria-label={t('upstreams.form.prices.remove')}
                onClick={() =>
                  update(rows.filter((other) => other.id !== row.id))
                }
              >
                <Trash2Icon />
              </Button>
            ) : null}
          </div>
          <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
            {PRICE_FIELDS.map((field) => (
              <label
                key={field}
                className="grid gap-1 text-xs text-muted-foreground"
              >
                {t(`upstreams.form.prices.${field}`)}
                <NumberInput
                  disabled={disabled}
                  min={0}
                  step="any"
                  value={row.price[field] ?? null}
                  aria-label={t(`upstreams.form.prices.${field}`)}
                  aria-invalid={props['aria-invalid']}
                  placeholder={
                    field.startsWith('cache_')
                      ? t('upstreams.form.prices.inputDefault')
                      : undefined
                  }
                  onChange={(value) =>
                    change(row.id, {
                      price: {
                        ...row.price,
                        [field]:
                          field.startsWith('cache_') && Number.isNaN(value)
                            ? null
                            : value,
                      },
                    })
                  }
                />
              </label>
            ))}
          </div>
          {row.model.trim() && lastIndex.get(row.model.trim()) !== index ? (
            <p className="text-xs text-amber-600 dark:text-amber-300">
              {t('keyValue.duplicate')}
            </p>
          ) : null}
        </div>
      ))}
      {readOnly ? (
        rows.length ? null : (
          <p className="text-sm text-muted-foreground">{t('keyValue.none')}</p>
        )
      ) : (
        <div>
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={disabled}
            onClick={() =>
              update([
                ...rows,
                {
                  id: nextRowId++,
                  model: '',
                  price: { input: NaN, output: NaN },
                },
              ])
            }
          >
            <PlusIcon />
            {t('upstreams.form.prices.add')}
          </Button>
        </div>
      )}
    </div>
  )
}
