// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  createSessionTitleStorageKey,
  useSessionTitles,
} from '#/features/workbench/sessions/lib/use-session-titles'

describe('createSessionTitleStorageKey', () => {
  it('partitions session titles by active identity', () => {
    expect(createSessionTitleStorageKey('account-a\u0000alice')).not.toBe(
      createSessionTitleStorageKey('account-b\u0000alice'),
    )
  })

  it('does not expose unescaped identity separators in the storage key', () => {
    expect(createSessionTitleStorageKey('account-a\u0000alice')).not.toContain(
      '\u0000',
    )
  })
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  localStorage.clear()
})

it('keeps a rename from another tab while the session list was closed', () => {
  const key = createSessionTitleStorageKey('work')
  const open = () => renderHook(() => useSessionTitles('work'))
  const first = open()
  act(() => first.result.current.setTitle('a', 'Original'))
  first.unmount()

  const newValue = JSON.stringify({ a: 'Renamed' })
  localStorage.setItem(key, newValue)
  window.dispatchEvent(new StorageEvent('storage', { key, newValue }))

  const reopened = open()
  expect(reopened.result.current.getTitle('a')).toBe('Renamed')
  act(() => reopened.result.current.setTitle('b', 'Second'))
  expect(JSON.parse(localStorage.getItem(key)!)).toEqual({
    a: 'Renamed',
    b: 'Second',
  })
})

it('keeps local edits across remounts if browser storage is full', () => {
  const open = () => renderHook(() => useSessionTitles('limited'))
  const first = open()
  vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
    throw new DOMException('Full', 'QuotaExceededError')
  })
  act(() => first.result.current.setTitle('a', 'Local'))
  first.unmount()
  expect(open().result.current.getTitle('a')).toBe('Local')
})
