import { showErrorToast } from '#/shared/lib/error-toast'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import * as React from 'react'

import {
  CheckCheckIcon,
  EyeOffIcon,
  RotateCcwIcon,
  SaveIcon,
  WrenchIcon,
} from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'

import {
  clearMcpToolSettings,
  getMcpToolSettings,
  patchMcpToolSettings,
} from '#/features/workbench/mcp-tools/lib/api'
import type { McpToolSettings } from '#/features/workbench/mcp-tools/lib/api'
import { Button } from '#/shared/ui/button'
import { Card } from '#/shared/ui/card'
import { Switch } from '#/shared/ui/switch'

const SETTINGS_QUERY_KEY = ['mcp-tool-settings']

export function McpToolsPage() {
  const { t } = useTranslation('mcpTools')
  const queryClient = useQueryClient()
  const settingsQuery = useQuery({
    queryKey: SETTINGS_QUERY_KEY,
    queryFn: getMcpToolSettings,
  })

  const [customizing, setCustomizing] = React.useState(false)
  const [selected, setSelected] = React.useState<Set<string>>(new Set())

  React.useEffect(() => {
    const data = settingsQuery.data
    if (!data) {
      return
    }
    setCustomizing(data.override !== null)
    setSelected(new Set(data.override ?? data.effective ?? data.availableTools))
  }, [settingsQuery.data])

  const saveMutation = useMutation({
    mutationFn: () =>
      customizing
        ? patchMcpToolSettings([...selected])
        : clearMcpToolSettings(),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: SETTINGS_QUERY_KEY })
      toast.success(t('saved'))
    },
    onError: showErrorToast,
  })

  const data: McpToolSettings | undefined = settingsQuery.data
  const visibleSet = customizing
    ? selected
    : new Set(data?.effective ?? data?.availableTools ?? [])

  const toggleTool = (name: string, enabled: boolean) => {
    setSelected((current) => {
      const next = new Set(current)
      if (enabled) {
        next.add(name)
      } else {
        next.delete(name)
      }
      return next
    })
  }

  if (settingsQuery.isError) {
    return <p className="text-sm text-destructive">{t('loadFailed')}</p>
  }

  return (
    <div className="grid min-w-0 gap-6">
      <div className="grid gap-2">
        <div className="flex items-center gap-2">
          <WrenchIcon className="size-5 text-muted-foreground" />
          <h1 className="text-xl font-semibold">{t('title')}</h1>
        </div>
        <p className="max-w-3xl text-sm text-muted-foreground">
          {t('description')}
        </p>
      </div>

      <Card className="grid gap-4 p-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="text-sm text-muted-foreground">
            {customizing ? t('customHint') : t('inheritedHint')}
            <span className="ml-2 text-foreground">
              {t('toolsCount', {
                count: visibleSet.size,
                total: data?.availableTools.length ?? 0,
              })}
            </span>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Button
              disabled={!customizing}
              onClick={() => setCustomizing(false)}
              size="sm"
              variant="outline"
            >
              <RotateCcwIcon className="size-4" />
              {t('followDefault')}
            </Button>
            <Button
              disabled={!customizing}
              onClick={() => setSelected(new Set(data?.availableTools ?? []))}
              size="sm"
              variant="outline"
            >
              <CheckCheckIcon className="size-4" />
              {t('selectAll')}
            </Button>
            <Button
              disabled={!customizing}
              onClick={() => setSelected(new Set())}
              size="sm"
              variant="outline"
            >
              <EyeOffIcon className="size-4" />
              {t('hideAll')}
            </Button>
            <Button
              disabled={saveMutation.isPending}
              onClick={() => saveMutation.mutate()}
              size="sm"
            >
              <SaveIcon className="size-4" />
              {t('save')}
            </Button>
          </div>
        </div>

        {!customizing ? (
          <div className="text-xs text-muted-foreground">
            {data && data.deploymentDefault !== null
              ? t('deploymentDefaultTools', {
                  tools: data.deploymentDefault.join(', '),
                })
              : t('noDefault')}
          </div>
        ) : null}
      </Card>

      <Card className="divide-y">
        {(data?.availableTools ?? []).map((name) => (
          <label
            className="flex cursor-pointer items-center justify-between gap-4 px-4 py-3"
            key={name}
          >
            <span className="font-mono text-sm">{name}</span>
            <Switch
              checked={visibleSet.has(name)}
              disabled={!customizing}
              onCheckedChange={(checked) => toggleTool(name, checked)}
            />
          </label>
        ))}
        {settingsQuery.isSuccess && (data?.availableTools.length ?? 0) === 0 ? (
          <p className="px-4 py-6 text-center text-sm text-muted-foreground">
            {t('emptyTools')}
          </p>
        ) : null}
      </Card>

      {!customizing && (settingsQuery.data?.availableTools.length ?? 0) > 0 ? (
        <div>
          <Button
            onClick={() => setCustomizing(true)}
            size="sm"
            variant="secondary"
          >
            {t('customize')}
          </Button>
        </div>
      ) : null}
    </div>
  )
}
