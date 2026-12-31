import { OpenVikingProvider, OV_PATHS } from '@openviking/react/client'
import { FileBrowser } from '@openviking/react/modules/file-browser'
import type {
  FileBrowserHandle,
  FileBrowserProps,
} from '@openviking/react/modules/file-browser'
import '@openviking/react/modules/file-browser/style.css'
import { useCallback } from 'react'
import type { RefObject } from 'react'

import { useAppConnection } from '#/features/connection/hooks/use-app-connection'
import { requestStudioModule } from '#/shared/api/module-request'
import {
  isHostedProvider,
  resolveConfiguredServiceProvider,
} from '#/shared/lib/studio-service'
import styles from '../workbench.module.css'

export function WorkbenchFileBrowser({
  ref,
  onDocumentSaved,
  ...props
}: FileBrowserProps & {
  defaultUri?: never
  uri: string | null
  onNavigate: NonNullable<FileBrowserProps['onNavigate']>
  slots?: NonNullable<FileBrowserProps['slots']> & { connectAgent?: never }
  ref?: RefObject<FileBrowserHandle | null>
  onDocumentSaved: () => void
}) {
  const { connection, serverMode } = useAppConnection()
  const showAgentConnect =
    isHostedProvider(
      resolveConfiguredServiceProvider(
        connection.baseUrl,
        connection.serviceSelection,
      ),
    ) || serverMode === 'api_key'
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
          className={styles.fileBrowser}
          agentConnect={
            showAgentConnect
              ? {
                  apiKey: connection.apiKey,
                  baseUrl: connection.baseUrl,
                  showOverseasTag: false,
                }
              : undefined
          }
        />
      </div>
    </OpenVikingProvider>
  )
}
