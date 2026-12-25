import type { ConnectionProfiles } from './profiles'
import type { ConnectionDraft } from './types'
import { resolveConfiguredServiceProvider } from '#/shared/lib/studio-service'

type Stored = Partial<ConnectionDraft>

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
  current: ConnectionProfiles,
  active: ConnectionDraft,
  fallback: Stored,
  target: ConnectionDraft,
) {
  const scope = service(target)
  const keys = new Set<string>()
  function matches(c: Stored, id: Stored = c) {
    return (
      !!scope &&
      service(c) === scope &&
      String(id.accountId ?? '').trim() === target.accountId &&
      String(id.userId ?? '').trim() === target.userId
    )
  }
  function collect(c: Stored, id: Stored = c) {
    if (id.apiKey && matches(c, id)) keys.add(id.apiKey)
  }
  collect(active)
  collect(fallback)
  for (const p of current.profiles) {
    collect(p.connection)
    if (p.workbenchIdentity) collect(p.connection, p.workbenchIdentity)
    for (const id of p.identities ?? []) collect(id)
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
  const changed: string[] = []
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
    // A workbench-only removal also needs to replace the saved profile.
    changed.push(p.id)
    return {
      ...p,
      connection,
      identities,
      workbenchIdentity: reset ? undefined : p.workbenchIdentity,
    }
  })
  return {
    catalog: { ...current, profiles },
    changed,
    active: clean(active),
    fallback: clean(fallback),
  }
}
