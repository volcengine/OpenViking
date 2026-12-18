import { OpenVikingProvider, OV_PATHS } from '@openviking/react/client'
import type { ConsoleManagedConversation } from '@openviking/react/modules/console'
import { Console } from '@openviking/react/modules/console'
import type { ConsoleMode } from '@openviking/react/modules/console'
import '@openviking/react/modules/console/style.css'
import { useQueryClient } from '@tanstack/react-query'
import { useCallback, useRef } from 'react'
import type { ReactNode } from 'react'

import { useAppConnection } from '#/features/connection/hooks/use-app-connection'
import { useInvalidateVikingFs } from '#/features/workbench/resources/hooks/viking-fm'
import { normalizeSessionMessagesResponse } from '#/features/workbench/sessions/lib/group-messages'
import { requestStudioModule } from '#/shared/api/module-request'
import { createRandomUuid } from '#/shared/lib/browser-crypto'
import type { ResourceOpenHandler } from '#/shared/lib/filesystem-search'
import styles from '../workbench.module.css'

const COMPILE_SUBMISSION_TTL_MS = 24 * 60 * 60 * 1000
const DETERMINISTIC_COMPILE_ERRORS = new Set([400, 401, 403, 404, 409, 422])

type PendingCompileSubmission = { body: string; key: string }

function compileSubmissionStorageKey(scopeKey: string) {
  return `ov.compile.console.submission:${scopeKey}`
}

function readStoredCompileSubmission(
  scopeKey: string,
): PendingCompileSubmission | null {
  try {
    const raw = window.sessionStorage.getItem(
      compileSubmissionStorageKey(scopeKey),
    )
    if (!raw) return null
    const parsed = JSON.parse(raw) as Partial<PendingCompileSubmission>
    if (typeof parsed.body !== 'string' || typeof parsed.key !== 'string')
      return null
    const submittedAt = Number(parsed.key.split(':')[0])
    if (
      !Number.isFinite(submittedAt) ||
      Date.now() - submittedAt > COMPILE_SUBMISSION_TTL_MS
    )
      return null
    return { body: parsed.body, key: parsed.key }
  } catch {
    return null
  }
}

function writeStoredCompileSubmission(
  scopeKey: string,
  submission: PendingCompileSubmission | null,
) {
  try {
    const storageKey = compileSubmissionStorageKey(scopeKey)
    if (submission)
      window.sessionStorage.setItem(storageKey, JSON.stringify(submission))
    else window.sessionStorage.removeItem(storageKey)
  } catch {
    // Ignore storage unavailability in private/restricted browser contexts.
  }
}

const filesystemWrites = new Set<string>([
  OV_PATHS.fsCp,
  OV_PATHS.fsMkdir,
  OV_PATHS.fsMv,
  OV_PATHS.fsRm,
  OV_PATHS.contentWrite,
  OV_PATHS.resources,
  OV_PATHS.skills,
  OV_PATHS.compile,
  OV_PATHS.packImport,
  OV_PATHS.packRestore,
])

export function WorkbenchConsole({
  conversation,
  mode,
  onModeChange,
  onOpenResource,
  onOpenLocalResourceImport,
  onFilesystemWrite,
  toolbar,
}: {
  onOpenResource: ResourceOpenHandler
  onOpenLocalResourceImport?: () => void
  onFilesystemWrite?: () => void
  toolbar: ReactNode
} & (
  | {
      conversation: ConsoleManagedConversation
      mode: ConsoleMode
      onModeChange: (mode: ConsoleMode) => void
    }
  | { conversation?: never; mode?: never; onModeChange?: never }
)) {
  const { identityScopeKey } = useAppConnection()
  const queryClient = useQueryClient()
  const { invalidateAll } = useInvalidateVikingFs()
  const hasConversation = Boolean(conversation)
  const pendingCompileRef = useRef<{
    scope: string
    submission: PendingCompileSubmission | null
  }>({ scope: identityScopeKey, submission: null })

  const request = useCallback<typeof fetch>(
    async (input, init) => {
      const url = new URL(String(input), window.location.origin)
      const isCompilePost =
        init?.method === 'POST' && url.pathname === OV_PATHS.compile

      let response: Response
      if (isCompilePost) {
        const headers = new Headers(init.headers)
        if (headers.has('Idempotency-Key')) {
          response = await requestStudioModule(input, init)
        } else {
          if (pendingCompileRef.current.scope !== identityScopeKey) {
            pendingCompileRef.current = {
              scope: identityScopeKey,
              submission: null,
            }
          }
          const bodyText = typeof init.body === 'string' ? init.body : ''
          const inMemory = pendingCompileRef.current.submission
          const restored = inMemory
            ? null
            : readStoredCompileSubmission(identityScopeKey)
          const reusable =
            inMemory && inMemory.body === bodyText
              ? inMemory
              : restored && restored.body === bodyText
                ? restored
                : null

          // If a previous submission's response was lost before remount, check
          // whether the server already accepted it before sending another POST.
          if (restored && restored.body === bodyText) {
            try {
              const recovered = await requestStudioModule(
                `/api/v1/compile/submissions/${encodeURIComponent(restored.key)}`,
                { method: 'GET', signal: init.signal },
              )
              if (recovered.ok) {
                pendingCompileRef.current.submission = null
                writeStoredCompileSubmission(identityScopeKey, null)
                void invalidateAll()
                onFilesystemWrite?.()
                return recovered
              }
            } catch {
              // Fall through to retry POST with the same Idempotency-Key.
            }
          }

          const submission = reusable ?? {
            body: bodyText,
            key: `${Date.now()}:${createRandomUuid()}`,
          }
          pendingCompileRef.current.submission = submission
          writeStoredCompileSubmission(identityScopeKey, submission)
          headers.set('Idempotency-Key', submission.key)

          response = await requestStudioModule(input, { ...init, headers })
          if (
            response.ok ||
            DETERMINISTIC_COMPILE_ERRORS.has(response.status)
          ) {
            if (pendingCompileRef.current.submission === submission) {
              pendingCompileRef.current.submission = null
            }
            writeStoredCompileSubmission(identityScopeKey, null)
          }
        }
      } else {
        response = await requestStudioModule(input, init)
      }

      if (
        response.ok &&
        hasConversation &&
        (!init?.method || init.method === 'GET') &&
        url.pathname === OV_PATHS.contentRead &&
        url.searchParams.get('raw') === 'true' &&
        url.searchParams.get('uri')?.endsWith('/messages.jsonl')
      ) {
        return normalizeSessionMessagesResponse(response)
      }

      if (
        response.ok &&
        init?.method !== 'GET' &&
        filesystemWrites.has(url.pathname)
      ) {
        void invalidateAll()
        onFilesystemWrite?.()
      }
      if (
        response.ok &&
        init?.method === 'POST' &&
        /^\/api\/v1\/sessions(?:\/[^/]+\/messages)?$/.test(url.pathname)
      ) {
        void queryClient.invalidateQueries({ queryKey: ['sessions'] })
        void queryClient.invalidateQueries({
          queryKey: ['conversation-first-message', identityScopeKey],
        })
      }
      return response
    },
    [
      hasConversation,
      invalidateAll,
      onFilesystemWrite,
      queryClient,
      identityScopeKey,
    ],
  )

  const commandOptions = { onOpenLocalResourceImport }

  return (
    <OpenVikingProvider baseUrl="" fetch={request}>
      <Console
        className={styles.console}
        {...(conversation
          ? { conversation, mode, onModeChange }
          : { modes: ['command'] as const })}
        scopeKey={identityScopeKey}
        commandOptions={commandOptions}
        slots={{ toolbar }}
        onOpenUri={(uri) => {
          if (/^https?:\/\//i.test(uri)) {
            window.open(uri, '_blank', 'noopener,noreferrer')
          } else if (/^viking:\/\//i.test(uri)) {
            void onOpenResource(uri)
          }
        }}
      />
    </OpenVikingProvider>
  )
}
