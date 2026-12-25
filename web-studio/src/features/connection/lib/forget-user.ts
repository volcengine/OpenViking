import { toast } from 'sonner'
import type { i18n } from 'i18next'
import { CREDENTIAL_SLOTS } from './credential-storage'
import type * as Credentials from './credential-storage'
import { pendingProfileCleanups } from './pending-profile-cleanup'
import { parseProfilesRecord } from './profiles'
import type { ConnectionProfiles } from './profiles'
import type { ConnectionDraft } from './types'
import { resolveConfiguredServiceProvider } from '#/shared/lib/studio-service'

type Stored = Partial<ConnectionDraft>
type Storage = Pick<
  typeof Credentials,
  'writeCredentialStorage' | 'flushCredentialStorage'
>

function service({ baseUrl, serviceSelection }: Stored) {
  if (typeof baseUrl !== 'string') return
  try {
    const url = new URL(baseUrl).href.replace(/\/+$/, '')
    return (
      resolveConfiguredServiceProvider(baseUrl, serviceSelection) + ' ' + url
    )
  } catch {
    return
  }
}

// Only keys known to belong to the deleted user may also be removed
// from an Admin field. The key and its owner can live in different profiles.
export function forgetUser(
  snapshot: ConnectionProfiles,
  active: ConnectionDraft,
  fallback: Stored,
  target: ConnectionDraft,
) {
  const scope = service(target)
  const keys = new Set<string>()
  function belongs(c: Stored, id: Stored) {
    return (
      !!scope &&
      service(c) === scope &&
      String(id.accountId ?? '').trim() === target.accountId &&
      String(id.userId ?? '').trim() === target.userId
    )
  }
  function collect(c: Stored, id: Stored = c) {
    if (id.apiKey && belongs(c, id)) keys.add(id.apiKey)
  }
  collect(active)
  collect(fallback)
  // A key first seen during a write or retry may belong to a recreated user.
  for (const p of snapshot.profiles) {
    collect(p.connection)
    if (p.workbenchIdentity) collect(p.connection, p.workbenchIdentity)
    for (const id of p.identities ?? []) collect(id)
  }
  function matches(c: Stored, id: Stored = c) {
    return belongs(c, id) && (!id.apiKey || keys.has(id.apiKey))
  }
  function clean<T extends Stored>(c: T): T {
    const data = matches(c)
    const admin =
      c.adminApiKey && keys.has(c.adminApiKey) && service(c) === scope
    if (!data && !admin) return c
    return {
      ...c,
      ...(data ? { userId: '', apiKey: '' } : {}),
      ...(admin ? { adminApiKey: '' } : {}),
    }
  }
  function cleanCatalog(current: ConnectionProfiles) {
    const profiles = current.profiles.map((p) => {
      const connection = clean(p.connection)
      const reset =
        p.workbenchIdentity && matches(p.connection, p.workbenchIdentity)
      const identities = p.identities?.filter((i) => !matches(i))
      if (
        connection === p.connection &&
        !reset &&
        identities?.length === p.identities?.length
      )
        return p
      return {
        ...p,
        connection,
        identities,
        workbenchIdentity: reset ? undefined : p.workbenchIdentity,
      }
    })
    return profiles.some((p, i) => p !== current.profiles[i])
      ? { ...current, profiles }
      : current
  }
  const catalog = cleanCatalog(snapshot)
  const backup = clean(fallback)
  return {
    catalog,
    active: clean(active),
    fallback: backup,
    persist(store: Storage, onFailure: (retry: () => Promise<void>) => void) {
      const [connectionSlot, profilesSlot] = CREDENTIAL_SLOTS
      function save(
        slot: (typeof CREDENTIAL_SLOTS)[number],
        value: object,
        merge: Credentials.SlotMerger,
      ) {
        try {
          store.writeCredentialStorage(slot, JSON.stringify(value), merge)
        } catch {
          // Storage reports failures. Still attempt the other slot.
        }
      }
      const cleanup: Credentials.SlotMerger = (stored, incoming) => {
        const latest = parseProfilesRecord(stored)
        if (!latest) return stored ?? incoming
        const next = cleanCatalog(latest)
        return next === latest ? stored! : JSON.stringify(next)
      }
      async function attempt(): Promise<void> {
        pendingProfileCleanups.add(cleanup)
        save(profilesSlot, catalog, cleanup)
        save(connectionSlot, backup, (stored, incoming) => {
          if (!stored) return incoming
          try {
            const latest: unknown = JSON.parse(stored)
            if (!latest || typeof latest !== 'object') return stored
            const next = clean(latest)
            return next === latest ? stored : JSON.stringify(next)
          } catch {
            return stored
          }
        })
        try {
          await store.flushCredentialStorage()
          pendingProfileCleanups.delete(cleanup)
        } catch {
          onFailure(attempt)
        }
      }
      return attempt()
    },
  }
}

// Separate actions keep one failed deletion from dismissing another's retry.
export function cleanupRetry(i18n: i18n) {
  return (retry: () => Promise<void>) => {
    toast.dismiss('credential-storage')
    toast.error(i18n.t('studio:credentialStorage.saveError'), {
      duration: Infinity,
      action: { label: i18n.t('studio:retry'), onClick: retry },
    })
  }
}
