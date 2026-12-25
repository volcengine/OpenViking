import type { ConnectionProfiles, SavedDataIdentity } from './profiles'
import type { WorkbenchIdentity } from './surface-context'
import { resolveConfiguredServiceProvider } from '#/shared/lib/studio-service'

function service({ baseUrl, serviceSelection }: SavedDataIdentity) {
  const provider = resolveConfiguredServiceProvider(baseUrl, serviceSelection)
  return provider + ' ' + baseUrl.trim().replace(/\/+$/, '')
}

// A 401 rejects one data key, not every credential for this User ID.
export function withoutRejectedKey(
  current: ConnectionProfiles,
  rejected: SavedDataIdentity,
) {
  const scope = service(rejected)
  function matches(c: SavedDataIdentity, id: WorkbenchIdentity = c) {
    return (
      id.apiKey === rejected.apiKey &&
      id.accountId === rejected.accountId &&
      id.userId === rejected.userId &&
      service(c) === scope
    )
  }
  const profiles = current.profiles.map((p) => {
    const clear = matches(p.connection)
    const reset =
      p.workbenchIdentity && matches(p.connection, p.workbenchIdentity)
    const identities = p.identities?.filter((i) => !matches(i))
    if (!clear && !reset && identities?.length === p.identities?.length)
      return p
    return {
      ...p,
      identities,
      connection: clear ? { ...p.connection, apiKey: '' } : p.connection,
      workbenchIdentity: reset ? undefined : p.workbenchIdentity,
    }
  })
  return profiles.some((p, i) => p !== current.profiles[i])
    ? { ...current, profiles }
    : current
}
