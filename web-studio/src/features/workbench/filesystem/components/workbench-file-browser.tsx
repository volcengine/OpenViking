import { OpenVikingProvider, OV_PATHS } from '@openviking/react/client'
import { FileBrowser } from '@openviking/react/modules/file-browser'
import type {
  FileBrowserHandle,
  FileBrowserProps,
} from '@openviking/react/modules/file-browser'
import '@openviking/react/modules/file-browser/style.css'
import { useCallback, useState } from 'react'
import type { RefObject } from 'react'
import { useTranslation } from 'react-i18next'

import { useAppConnection } from '#/features/connection/hooks/use-app-connection'
import { requestStudioModule } from '#/shared/api/module-request'
import { resolveConfiguredServiceProvider } from '#/shared/lib/studio-service'
import styles from '../workbench.module.css'

export function WorkbenchFileBrowser({
  ref,
  onDocumentSaved,
  ...props
}: FileBrowserProps & {
  ref?: RefObject<FileBrowserHandle | null>
  onDocumentSaved: () => void
}) {
  const { t } = useTranslation('filesystem')
  const { connection, serverMode } = useAppConnection()
  const showAgentConnect =
    resolveConfiguredServiceProvider(
      connection.baseUrl,
      connection.serviceSelection,
    ) === 'volcengine' || serverMode === 'api_key'
  const [initialUri] = useState(props.defaultExpandedPathUri)
  const request = useCallback<typeof fetch>(
    async (input, init) => {
      const response = await requestStudioModule(input, init)
      if (
        init?.method === 'POST' &&
        response.ok &&
        new URL(String(input), window.location.origin).pathname ===
          OV_PATHS.contentWrite
      ) {
        const body = await response
          .clone()
          .json()
          .catch(() => undefined)
        if (body?.status === 'ok') onDocumentSaved()
      }
      return response
    },
    [onDocumentSaved],
  )

  return (
    <OpenVikingProvider baseUrl="" fetch={request}>
      <div className="flex min-h-0 min-w-0 flex-1">
        <FileBrowser
          {...props}
          ref={ref}
          defaultExpandedPathUri={initialUri}
          className={styles.fileBrowser}
          agentConnect={
            showAgentConnect
              ? {
                  apiKey: connection.apiKey,
                  baseUrl: connection.baseUrl,
                  overseasTagMode: 'never',
                }
              : undefined
          }
          labels={{
            actionBar: {
              connectAgent: t('ide.connectAgent'),
              importResources: t('importMenu.trigger'),
            },
          }}
        />
      </div>
    </OpenVikingProvider>
  )
}
