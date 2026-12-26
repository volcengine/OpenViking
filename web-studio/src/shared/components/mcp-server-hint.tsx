import { useTranslation } from 'react-i18next'

const toolUri =
  /^(viking:\/\/(?:agent|~|user\/[a-zA-Z0-9_.@+-]+)\/tools)\/([a-zA-Z0-9_-]{1,64})\/[a-zA-Z0-9_.-]{1,128}\.json$/

export function McpServerHint({ uri }: { uri: string }) {
  const { t } = useTranslation('arranger')
  const match = toolUri.exec(uri)
  if (!match) return null
  const [, root, server] = match
  const command = `ov mcps show -p '${root}' -o json -- '${server}'`

  return (
    <details className="shrink-0 break-all px-3 py-2 text-xs">
      <summary className="cursor-pointer font-medium">
        {t('live.inspectServer', { server, root })}
      </summary>
      <p className="mt-2 text-muted-foreground">
        {t('live.inspectServerHelp')}
      </p>
      <code className="mt-1 block select-all rounded bg-muted p-2">
        {command}
      </code>
    </details>
  )
}
