import * as React from 'react'
import { toast } from 'sonner'
import type { AppConnectionContextValue } from '../lib/connection-runtime'
import type { ConnectionDraft } from '../lib/types'
import type { ConnectionProfiles, forgetSavedUser } from '../lib/profiles'
import {
  cleanConnection,
  cleanProfiles,
  watchDeletions,
} from '../lib/forget-user'

// Each Studio owns its storage and client. Deletion may finish through an
// older callback, even between a switch and the render that commits it.
export function useUserCleanup(
  restored: ConnectionDraft,
  setRaw: (next: ConnectionDraft) => void,
  profiles: React.RefObject<ConnectionProfiles | null>,
  baseline: React.RefObject<ConnectionProfiles>,
  setProfiles: (next: ConnectionProfiles) => void,
  forget: typeof forgetSavedUser,
  onClear: (next: ConnectionDraft) => void,
  t: (key: 'studio:credentialStorage.cleanupError' | 'studio:retry') => string,
) {
  const connection = React.useMemo(() => cleanConnection(restored), [restored])
  const handledConnection = React.useRef<ConnectionDraft | null>(null)
  const live = React.useRef<{
    connection: ConnectionDraft
    onClear: typeof onClear
  } | null>(null)
  React.useLayoutEffect(() => {
    live.current = { connection, onClear }
    return () => {
      live.current = null
    }
  }, [connection, onClear])
  const setConnection = React.useCallback(
    (next: ConnectionDraft) => {
      if (live.current) live.current.connection = next
      setRaw(next)
    },
    [setRaw],
  )
  const apply = React.useCallback(
    (next: ConnectionProfiles) => {
      profiles.current = next
      baseline.current = cleanProfiles(baseline.current)
      setProfiles(next)
      const active = live.current
      if (!active) return
      const cleaned = cleanConnection(active.connection)
      if (cleaned === active.connection) return
      handledConnection.current = cleaned
      active.onClear(cleaned)
      setConnection(cleaned)
    },
    [profiles, baseline, setProfiles, setConnection],
  )
  React.useEffect(
    () => watchDeletions(() => apply(cleanProfiles(profiles.current!))),
    [profiles, apply],
  )
  const forgetDeletedUser = React.useCallback<
    AppConnectionContextValue['forgetDeletedUser']
  >(
    (service, account, user, event) => {
      function report(retry: () => void) {
        toast.error(t('studio:credentialStorage.cleanupError'), {
          duration: Infinity,
          action: { label: t('studio:retry'), onClick: retry },
        })
      }
      apply(forget(profiles.current!, service, account, user, report, event))
    },
    [apply, forget, profiles, t],
  )
  return { connection, handledConnection, setConnection, forgetDeletedUser }
}
