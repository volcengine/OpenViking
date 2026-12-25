import type { SlotMerger } from './credential-storage'

// Keep a failed deletion effective for writes queued before the user retries.
// Each cleanup is scoped to the credentials known when that deletion started.
export const pendingProfileCleanups = new Set<SlotMerger>()

export function withPendingCleanups(
  merge?: SlotMerger,
): SlotMerger | undefined {
  const pending = [...pendingProfileCleanups].filter((clean) => clean !== merge)
  if (!pending.length) return merge
  return (stored, incoming) => {
    const next = merge ? merge(stored, incoming) : incoming
    return pending.reduce((value, clean) => clean(value, value), next)
  }
}
