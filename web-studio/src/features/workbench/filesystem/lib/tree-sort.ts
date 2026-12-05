import { useState } from 'react'

import { writeStoredJson } from './utils'

const STORAGE_KEY = 'openviking.filesystem.treeSort'
export const TREE_SORT_OPTIONS = [
  { id: 'mtimeDesc', sortBy: 'mtime', sortOrder: 'desc' },
  { id: 'mtimeAsc', sortBy: 'mtime', sortOrder: 'asc' },
  { id: 'nameAsc', sortBy: 'name', sortOrder: 'asc' },
  { id: 'nameDesc', sortBy: 'name', sortOrder: 'desc' },
] as const

export type TreeSort = (typeof TREE_SORT_OPTIONS)[number]

function readTreeSort(): TreeSort {
  try {
    const id: unknown = JSON.parse(
      window.localStorage.getItem(STORAGE_KEY) ?? 'null',
    )
    return (
      TREE_SORT_OPTIONS.find((option) => option.id === id) ??
      TREE_SORT_OPTIONS[0]
    )
  } catch {
    return TREE_SORT_OPTIONS[0]
  }
}

export function useTreeSort() {
  const [sort, setSort] = useState(readTreeSort)

  function changeSort(id: unknown) {
    const next = TREE_SORT_OPTIONS.find((option) => option.id === id)
    if (!next) return
    setSort(next)
    writeStoredJson(STORAGE_KEY, next.id)
  }

  return { sort, changeSort }
}
