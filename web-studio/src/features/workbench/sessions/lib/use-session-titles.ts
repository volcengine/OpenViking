import { useCallback, useSyncExternalStore } from 'react'

const STORAGE_KEY = 'ov-session-titles'
type Titles = Record<string, string>
const snapshots = new Map<string, { raw: string | null; titles: Titles }>()

export function createSessionTitleStorageKey(identityScopeKey: string): string {
  return `${STORAGE_KEY}.${encodeURIComponent(identityScopeKey)}`
}

function getTitlesSnapshot(storageKey: string): Titles {
  const current = snapshots.get(storageKey)
  let raw: string | null = null
  try {
    raw = localStorage.getItem(storageKey)
  } catch {
    if (current) return current.titles
  }
  if (current?.raw === raw) return current.titles

  let titles: Titles = {}
  try {
    if (raw) titles = JSON.parse(raw) as Titles
  } catch {
    // Keep a stable empty snapshot until the stored value changes.
  }
  snapshots.set(storageKey, { raw, titles })
  return titles
}

function writeTitles(storageKey: string, titles: Titles) {
  const serialized = JSON.stringify(titles)
  let raw: string | null = serialized
  try {
    localStorage.setItem(storageKey, serialized)
  } catch {
    // Keep local edits until another tab changes the last readable value.
    raw = snapshots.get(storageKey)?.raw ?? null
  }
  snapshots.set(storageKey, { raw, titles })
  window.dispatchEvent(
    new StorageEvent('storage', { key: storageKey, newValue: serialized }),
  )
}

function subscribe(storageKey: string, onStoreChange: () => void) {
  const handler = (event: StorageEvent) => {
    if (event.key === storageKey || event.key === null) onStoreChange()
  }
  window.addEventListener('storage', handler)
  return () => window.removeEventListener('storage', handler)
}

export function setSessionTitle(
  identityScopeKey: string,
  sessionId: string,
  title: string,
) {
  const storageKey = createSessionTitleStorageKey(identityScopeKey)
  const titles = { ...getTitlesSnapshot(storageKey), [sessionId]: title }
  writeTitles(storageKey, titles)
}

export function removeSessionTitle(
  identityScopeKey: string,
  sessionId: string,
) {
  const storageKey = createSessionTitleStorageKey(identityScopeKey)
  const titles = { ...getTitlesSnapshot(storageKey) }
  delete titles[sessionId]
  writeTitles(storageKey, titles)
}

export function useSessionTitles(identityScopeKey: string) {
  const storageKey = createSessionTitleStorageKey(identityScopeKey)
  const subscribeToScope = useCallback(
    (onStoreChange: () => void) => subscribe(storageKey, onStoreChange),
    [storageKey],
  )
  const getSnapshot = useCallback(
    () => getTitlesSnapshot(storageKey),
    [storageKey],
  )
  const titles = useSyncExternalStore(
    subscribeToScope,
    getSnapshot,
    getSnapshot,
  )

  const getTitle = useCallback(
    (sessionId: string) => titles[sessionId] ?? sessionId,
    [titles],
  )
  const setTitle = useCallback(
    (sessionId: string, title: string) =>
      setSessionTitle(identityScopeKey, sessionId, title),
    [identityScopeKey],
  )
  const removeTitle = useCallback(
    (sessionId: string) => removeSessionTitle(identityScopeKey, sessionId),
    [identityScopeKey],
  )

  return { getTitle, removeTitle, setTitle, titles }
}
