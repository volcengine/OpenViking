import type * as Credentials from './credential-storage'
import { parseProfilesRecord, PROFILES_STORAGE_KEY } from './profiles'
import type { ConnectionProfiles, SavedDataIdentity } from './profiles'
import type { WorkbenchIdentity } from './surface-context'
import { resolveConfiguredServiceProvider } from '#/shared/lib/studio-service'

function service({ baseUrl, serviceSelection }: SavedDataIdentity) {
  const provider = resolveConfiguredServiceProvider(baseUrl, serviceSelection)
  return provider + ' ' + baseUrl.trim().replace(/\/+$/, '')
}

// A 401 rejects one data key, not every credential for this User ID.
function withoutRejectedKey(
  current: ConnectionProfiles,
  rejected: SavedDataIdentity,
) {
  const scope = service(rejected)
  function matches(c: SavedDataIdentity, id: WorkbenchIdentity = c) {
    return (
      service(c) === scope &&
      (['apiKey', 'accountId', 'userId'] as const).every(
        (field) =>
          typeof id[field] === 'string' && id[field].trim() === rejected[field],
      )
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

export async function forgetRejectedKey(
  current: ConnectionProfiles,
  rejected: SavedDataIdentity,
  storage: Pick<
    typeof Credentials,
    'writeCredentialStorage' | 'flushCredentialStorage'
  >,
  apply: (next: ConnectionProfiles) => void,
) {
  const next = withoutRejectedKey(current, rejected)
  if (next === current) return
  apply(next)
  try {
    // Recheck the exact key against the latest slot so a replacement survives.
    storage.writeCredentialStorage(
      PROFILES_STORAGE_KEY,
      JSON.stringify(next),
      (stored, incoming) => {
        const latest = parseProfilesRecord(stored)
        if (!latest) return stored ?? incoming
        const clean = withoutRejectedKey(latest, rejected)
        return clean === latest ? stored! : JSON.stringify(clean)
      },
    )
    await storage.flushCredentialStorage()
  } catch {
    // Storage reports the write failure. Preserve the original switch error.
  }
}
