import {
  cleanConnectionSlot,
  forgetUser,
  sameService,
  staleCredentialFilter,
} from '#/features/connection/lib/forget-user'
import type { WorkbenchIdentity } from '#legacy/features/connection/lib/surface-context'
import {
  readCredentialStorage,
  writeCredentialStorage,
} from '#legacy/features/connection/lib/credential-storage'
import type { ConnectionDraft } from '#legacy/features/connection/lib/types'
import { createRandomUuid } from '#legacy/shared/lib/browser-crypto'
import { resolveConfiguredServiceProvider } from '#legacy/shared/lib/studio-service'

export const PROFILES_STORAGE_KEY = 'ov_console_connection_profiles'

export type SavedDataIdentity = Pick<
  ConnectionDraft,
  'baseUrl' | 'serviceSelection' | 'accountId' | 'userId' | 'apiKey'
>

/** Serialized deletions are kept bounded; profile ids are uuid-sized. */
export const MAX_DELETED_PROFILE_IDS = 100

function isConnectionProfile(value: unknown): value is ConnectionProfile {
  if (!value || typeof value !== 'object') return false
  const { id, name, connection } = value as {
    id?: unknown
    name?: unknown
    connection?: unknown
  }
  if (
    typeof id !== 'string' ||
    !id ||
    typeof name !== 'string' ||
    !name.trim() ||
    !connection ||
    typeof connection !== 'object'
  )
    return false
  const fields = connection as Record<string, unknown>
  return (
    ['accountId', 'userId', 'apiKey', 'adminApiKey', 'baseUrl'].every(
      (key) => typeof fields[key] === 'string',
    ) &&
    ['opensource', 'volcengine'].includes(fields.serviceSelection as string)
  )
}

function cleanDeletedIds(value: unknown): Array<string> {
  if (!Array.isArray(value)) return []
  return value
    .filter((id): id is string => typeof id === 'string' && Boolean(id))
    .slice(-MAX_DELETED_PROFILE_IDS)
}

function isSavedDataIdentity(value: unknown): value is SavedDataIdentity {
  if (!value || typeof value !== 'object') return false
  const entry = value as Record<string, unknown>
  return (
    (entry.serviceSelection === undefined ||
      entry.serviceSelection === 'auto' ||
      entry.serviceSelection === 'opensource' ||
      entry.serviceSelection === 'volcengine') &&
    typeof entry.baseUrl === 'string' &&
    isValidConnectionUrl(entry.baseUrl) &&
    ['baseUrl', 'accountId', 'userId', 'apiKey'].every(
      (key) => typeof entry[key] === 'string' && Boolean(entry[key].trim()),
    )
  )
}

function uniqueDataIdentities(values: readonly unknown[]): SavedDataIdentity[] {
  const seen = new Set<string>()
  return values.filter(isSavedDataIdentity).flatMap((entry) => {
    const provider = resolveConfiguredServiceProvider(
      entry.baseUrl,
      entry.serviceSelection,
    )
    if (provider === 'unknown') return []
    const normalized: SavedDataIdentity = {
      baseUrl: entry.baseUrl.trim(),
      serviceSelection: provider,
      accountId: entry.accountId.trim(),
      userId: entry.userId.trim(),
      apiKey: entry.apiKey.trim(),
    }
    const key = JSON.stringify([
      normalized.serviceSelection,
      normalized.baseUrl.replace(/\/+$/, ''),
      normalized.accountId,
      normalized.userId,
      normalized.apiKey,
    ])
    if (seen.has(key)) return []
    seen.add(key)
    return [normalized]
  })
}

/** Local credentials only; never discovers identities from a server directory. */
export function savedDataIdentities(
  profiles: readonly ConnectionProfile[],
  connection: ConnectionDraft,
): SavedDataIdentity[] {
  const provider = resolveConfiguredServiceProvider(
    connection.baseUrl,
    connection.serviceSelection,
  )
  const url = connection.baseUrl.trim().replace(/\/+$/, '')
  return uniqueDataIdentities([
    connection,
    ...profiles.flatMap((profile) => [
      profile.connection,
      ...(Array.isArray(profile.identities) ? profile.identities : []),
    ]),
  ]).filter(
    (identity) =>
      identity.baseUrl.replace(/\/+$/, '') === url &&
      identity.serviceSelection === provider,
  )
}

export type ConnectionProfile = {
  id: string
  name: string
  connection: ConnectionDraft
  identities?: SavedDataIdentity[]
  workbenchIdentity?: WorkbenchIdentity
  managementAccountId?: string
}
export type ConnectionProfiles = {
  activeId: string
  profiles: Array<ConnectionProfile>
  /** Ids deleted in a window, so a window opened earlier cannot save them back. */
  deletedIds?: Array<string>
}

/** Service navigation groups credentials without changing the saved profiles. */
export function groupProfilesByService(
  profiles: readonly ConnectionProfile[],
): ConnectionProfile[][] {
  const groups = new Map<string, ConnectionProfile[]>()
  for (const profile of profiles) {
    const connection = normalizeProfileConnection(profile.connection)
    const key = JSON.stringify([
      connection.serviceSelection,
      connection.baseUrl.trim().replace(/\/+$/, ''),
    ])
    const group = groups.get(key)
    if (group) group.push(profile)
    else groups.set(key, [profile])
  }
  return [...groups.values()]
}

export function isValidConnectionUrl(value: string): boolean {
  try {
    const url = new URL(value.trim())
    return (
      ['http:', 'https:'].includes(url.protocol) &&
      !url.username &&
      !url.password
    )
  } catch {
    return false
  }
}

// Display and runtime must use the same provider, including official hosted URLs.
export function normalizeProfileConnection(
  connection: ConnectionDraft,
): ConnectionDraft {
  const provider = resolveConfiguredServiceProvider(
    connection.baseUrl,
    connection.serviceSelection,
  )
  return {
    ...connection,
    serviceSelection: provider === 'volcengine' ? 'volcengine' : 'opensource',
  }
}

export function connectionProfileFingerprint(
  connection: ConnectionDraft,
): string {
  const normalized = normalizeProfileConnection(connection)
  return JSON.stringify([
    normalized.serviceSelection,
    normalized.baseUrl.trim().replace(/\/+$/, ''),
    normalized.accountId,
    normalized.userId,
    normalized.apiKey,
    normalized.adminApiKey,
  ])
}

function parseProfilesRecord(raw: string | null): ConnectionProfiles | null {
  if (!raw) return null
  try {
    const value: unknown = JSON.parse(raw)
    if (!value || typeof value !== 'object') return null
    const { activeId, profiles, deletedIds } = value as {
      activeId?: unknown
      profiles?: unknown
      deletedIds?: unknown
    }
    if (!Array.isArray(profiles)) return null
    const valid = profiles.filter(isConnectionProfile)
    const unique = valid
      .filter(
        (profile, index) =>
          valid.findIndex((p) => p.id === profile.id) === index,
      )
      .map(({ identities, ...saved }) => ({
        ...saved,
        connection: normalizeProfileConnection(saved.connection),
        ...(Array.isArray(identities)
          ? { identities: uniqueDataIdentities(identities) }
          : {}),
      }))
    const cleaned = cleanDeletedIds(deletedIds)
    return {
      activeId: typeof activeId === 'string' ? activeId : '',
      profiles: unique,
      ...(cleaned.length ? { deletedIds: cleaned } : {}),
    }
  } catch {
    return null
  }
}

export function readConnectionProfiles(
  fallback: ConnectionDraft,
): ConnectionProfiles {
  try {
    const parsed = parseProfilesRecord(
      readCredentialStorage(PROFILES_STORAGE_KEY),
    )
    if (parsed?.profiles.length) {
      return {
        ...parsed,
        activeId: parsed.profiles.some((p) => p.id === parsed.activeId)
          ? parsed.activeId
          : parsed.profiles[0].id,
      }
    }
  } catch {
    // Restricted storage or an older malformed value must not lose the legacy connection.
  }
  return {
    activeId: 'default',
    profiles: [
      {
        id: 'default',
        name: 'Default',
        connection: normalizeProfileConnection(fallback),
      },
    ],
  }
}

export function forgetSavedUser(
  current: ConnectionProfiles,
  service: ConnectionDraft,
  accountId: string,
  userId: string,
  baseline?: { current: ConnectionProfiles },
): ConnectionProfiles {
  const clean = (profiles: ConnectionProfiles) =>
    forgetUser(profiles, service, accountId, userId)
  const next = clean(current)
  // Another window may have saved this identity or rotated unrelated keys.
  // Apply only the deletion to the latest record on every storage retry.
  writeCredentialStorage(
    PROFILES_STORAGE_KEY,
    JSON.stringify(next),
    (stored, incoming) => {
      if (stored === null) return incoming
      const latest = parseProfilesRecord(stored)
      if (!latest) return stored
      const cleaned = clean(latest)
      return cleaned === latest ? stored : JSON.stringify(cleaned)
    },
    () => {
      if (baseline) baseline.current = clean(baseline.current)
    },
  )
  // The fallback slot can belong to a different profile or window.
  const cleanSlot = (raw: string | null) =>
    cleanConnectionSlot(raw, service, accountId, userId)
  const slot = 'ov_console_connection'
  writeCredentialStorage(
    slot,
    cleanSlot(readCredentialStorage(slot)),
    cleanSlot,
  )
  return next
}

export function persistConnectionProfiles(
  value: ConnectionProfiles,
  baseline?: { current: ConnectionProfiles },
  resetWorkbenchId?: string,
): void {
  try {
    writeCredentialStorage(
      PROFILES_STORAGE_KEY,
      JSON.stringify(value),
      (stored, incoming) => {
        // Read at execution time: an earlier queued write may have failed.
        const previous = baseline?.current
        const edited = previous && changedProfileIds(previous, value)
        const before =
          previous && new Map(previous.profiles.map((p) => [p.id, p]))
        return mergeConnectionProfiles(
          stored,
          incoming,
          edited,
          before,
          resetWorkbenchId,
        )
      },
      () => {
        if (baseline) baseline.current = value
      },
    )
  } catch {
    // Match the existing connection persistence in restricted browsers.
  }
}

function profileContentKey(profile: ConnectionProfile): string {
  return JSON.stringify([
    profile.name,
    connectionProfileFingerprint(profile.connection),
    profile.identities ?? [],
  ])
}

/** Profiles this window edited or added relative to its previous snapshot. */
export function changedProfileIds(
  previous: ConnectionProfiles,
  next: ConnectionProfiles,
): string[] {
  const before = new Map(previous.profiles.map((p) => [p.id, p]))
  return next.profiles.flatMap((profile) => {
    const saved = before.get(profile.id)
    return !saved || profileContentKey(saved) !== profileContentKey(profile)
      ? [profile.id]
      : []
  })
}

// A data credential belongs to its service and identity. Never move a key
// between identities when another window changes the configured user.
function mergeEdits(
  previous: ConnectionProfile,
  local: ConnectionProfile,
  stored: ConnectionProfile,
) {
  const old = previous.connection
  const next = local.connection
  const latest = stored.connection
  if (!sameService(old, next)) return local
  const name = local.name === previous.name ? stored.name : local.name
  if (!sameService(old, latest)) return { ...stored, name }
  const data = sameSelection(old, next) ? latest : next
  return {
    ...local,
    name,
    connection: {
      ...latest,
      accountId: data.accountId,
      userId: data.userId,
      apiKey: data.apiKey,
      adminApiKey:
        next.adminApiKey === old.adminApiKey
          ? latest.adminApiKey
          : next.adminApiKey,
    },
    identities:
      JSON.stringify(local.identities ?? []) ===
      JSON.stringify(previous.identities ?? [])
        ? stored.identities
        : local.identities,
  }
}

export function sameDataConnection(a: ConnectionDraft, b: ConnectionDraft) {
  return sameService(a, b) && sameSelection(a, b)
}

function sameSelection(a?: WorkbenchIdentity, b?: WorkbenchIdentity) {
  return (
    a?.accountId === b?.accountId &&
    a?.userId === b?.userId &&
    a?.apiKey === b?.apiKey
  )
}

/**
 * Merges a whole-slot profile save with what another window stored meanwhile:
 * edited profiles and activeId from this window win, untouched profiles keep
 * stored credentials and unchanged workbench selections, and deletions
 * stay deleted unless mutual deletions would empty the catalogue.
 */
export function mergeConnectionProfiles(
  stored: string | null,
  incoming: string,
  changedIds?: Iterable<string>,
  before?: ReadonlyMap<string, ConnectionProfile>,
  resetWorkbenchId?: string,
): string {
  const next = parseProfilesRecord(incoming)
  const current = next ? parseProfilesRecord(stored) : null
  if (!next || !current) return incoming
  const edited = changedIds ? new Set(changedIds) : null
  const deleted = new Set([
    ...(current.deletedIds ?? []),
    ...(next.deletedIds ?? []),
  ])
  const storedById = new Map(current.profiles.map((p) => [p.id, p]))
  const profiles: ConnectionProfile[] = []
  const ids = new Set<string>()
  const fingerprints = new Set<string>()
  const clean =
    before && staleCredentialFilter(before.values(), current.profiles)
  const add = (candidate: ConnectionProfile) => {
    const profile = clean ? clean(candidate) : candidate
    const fingerprint = connectionProfileFingerprint(profile.connection)
    // Rotated keys can leave distinct saved profiles with the same empty key.
    // Keep both IDs so the stored pass cannot reintroduce a pre-deletion key.
    const keepById = !profile.connection.apiKey && storedById.has(profile.id)
    if (ids.has(profile.id) || (!keepById && fingerprints.has(fingerprint)))
      return
    profiles.push(profile)
    ids.add(profile.id)
    fingerprints.add(fingerprint)
  }
  for (const profile of next.profiles) {
    if (deleted.has(profile.id)) continue
    const storedProfile = storedById.get(profile.id)
    if (!storedProfile || !edited) {
      add(profile)
      continue
    }
    const previous = before?.get(profile.id)
    const local = edited.has(profile.id)
    const content = !local
      ? storedProfile
      : previous
        ? mergeEdits(previous, profile, storedProfile)
        : profile
    // A surface switch can change the selection independently of profile edits.
    // Keep the latest stored selection unless this window changed it explicitly.
    // An explicit reset may be undefined both before and after the edit.
    const selected =
      profile.id === resetWorkbenchId ||
      (previous
        ? !sameSelection(previous.workbenchIdentity, profile.workbenchIdentity)
        : local)
    const selection = selected ? profile : storedProfile
    add({
      ...content,
      workbenchIdentity: sameService(selection.connection, content.connection)
        ? selection.workbenchIdentity
        : content.workbenchIdentity,
      ...(profile.managementAccountId
        ? { managementAccountId: profile.managementAccountId }
        : {}),
    })
  }
  for (const profile of current.profiles)
    if (!deleted.has(profile.id)) add(profile)
  if (!profiles.length) {
    for (const profile of [...current.profiles, ...next.profiles]) {
      deleted.delete(profile.id)
      add(profile)
    }
  }
  const activeId =
    [next.activeId, current.activeId].find((id) => ids.has(id)) ??
    (profiles[0]?.id || next.activeId)
  return JSON.stringify({
    activeId,
    profiles,
    ...(deleted.size
      ? { deletedIds: [...deleted].slice(-MAX_DELETED_PROFILE_IDS) }
      : {}),
  })
}

/** Deletes a profile and records it, so an older window cannot resurrect it. */
export function removeConnectionProfile(
  value: ConnectionProfiles,
  id: string,
): ConnectionProfiles {
  if (id === value.activeId) return value
  return {
    ...value,
    profiles: value.profiles.filter((profile) => profile.id !== id),
    deletedIds: [...(value.deletedIds ?? []), id].slice(
      -MAX_DELETED_PROFILE_IDS,
    ),
  }
}

export function updateActiveProfile(
  value: ConnectionProfiles,
  connection: ConnectionDraft,
  rememberIdentity = false,
): ConnectionProfiles {
  return {
    ...value,
    profiles: value.profiles.map((profile) => {
      if (profile.id !== value.activeId) return profile
      const previous = profile.connection
      const history = Array.isArray(profile.identities)
        ? profile.identities
        : []
      const identities = uniqueDataIdentities(
        rememberIdentity ? [previous, ...history] : history,
      ).filter((identity) => {
        if (rememberIdentity || previous.apiKey === connection.apiKey)
          return true
        // Replacing/removing a configured key must not resurrect it from history.
        return (
          identity.baseUrl.replace(/\/+$/, '') !==
            previous.baseUrl.trim().replace(/\/+$/, '') ||
          identity.accountId !== previous.accountId ||
          identity.userId !== previous.userId
        )
      })
      return {
        ...profile,
        connection: normalizeProfileConnection(connection),
        ...(identities.length || profile.identities ? { identities } : {}),
      }
    }),
  }
}

// Explicit identity switches preserve the previous identity and its credentials.
// Ordinary configuration edits still update the selected profile in place.
export function activateIdentityProfile(
  value: ConnectionProfiles,
  connection: ConnectionDraft,
): ConnectionProfiles {
  const normalized = normalizeProfileConnection(connection)
  const fingerprint = connectionProfileFingerprint(normalized)
  const existing = value.profiles.find(
    (profile) =>
      connectionProfileFingerprint(profile.connection) === fingerprint,
  )
  if (existing) return { ...value, activeId: existing.id }
  const id = createRandomUuid()
  return {
    activeId: id,
    profiles: [
      ...value.profiles,
      {
        id,
        name: `${normalized.accountId}/${normalized.userId}`,
        connection: normalized,
      },
    ],
  }
}
