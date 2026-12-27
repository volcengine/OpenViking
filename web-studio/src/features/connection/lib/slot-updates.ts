import type { SlotMerger } from './credential-storage'

// One queue per storage instance. Replay failed edits on the old record
// before merging a newer selection. A full replacement supersedes them.
export class SlotUpdates {
  private pending = new Map<string, Set<SlotMerger>>()

  prepare(slot: string, merge?: SlotMerger): SlotMerger | undefined {
    if (!merge) return
    let edits = this.pending.get(slot)
    if (merge.retryState === 'new') {
      merge.retryState = 'pending'
      if (!edits) this.pending.set(slot, (edits = new Set()))
      edits.add(merge)
    }
    if (!edits) return merge
    return (stored, incoming) => {
      if (merge.retryState === 'pending') stored ??= incoming
      for (const edit of edits)
        if (edit !== merge && stored !== null) stored = edit(stored, stored)
      return merge(stored, incoming)
    }
  }

  saved(slot: string) {
    for (const edit of this.pending.get(slot) ?? []) edit.retryState = 'saved'
    this.pending.delete(slot)
  }
}
