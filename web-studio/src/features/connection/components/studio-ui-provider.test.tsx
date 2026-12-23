// @vitest-environment jsdom
import { act, fireEvent, render, screen } from '@testing-library/react'
import { useState } from 'react'
import { expect, it, vi } from 'vitest'
import { getI18n } from '@openviking/react/i18n'
import { FileTree } from '@openviking/react/components/file-tree'
import { syncSharedUiLanguage } from '#/i18n/shared-ui'
import { StudioUiProvider } from './studio-ui-provider'

const state = vi.hoisted(() => ({
  language: 'zh-CN',
}))
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ i18n: { language: state.language } }),
}))
it('updates shared language without remounting the Studio shell', async () => {
  function Filter() {
    const [value, setValue] = useState('')
    return (
      <input
        aria-label="Filter"
        value={value}
        onChange={(event) => setValue(event.target.value)}
      />
    )
  }
  const tree = () => (
    <StudioUiProvider>
      <Filter />
      <FileTree rows={[]} />
    </StudioUiProvider>
  )
  const ui = getI18n()
  const previousLanguage = ui.language
  await syncSharedUiLanguage(state.language)
  const { rerender, unmount } = render(tree())
  try {
    expect(screen.getByText('暂无文件')).toBeTruthy()
    const input = screen.getByRole<HTMLInputElement>('textbox', {
      name: 'Filter',
    })
    fireEvent.change(input, { target: { value: 'kept' } })
    state.language = 'en-US'
    rerender(tree())
    await act(async () => {
      await syncSharedUiLanguage(state.language)
    })
    expect(screen.getByText('No files yet')).toBeTruthy()
    expect(screen.getByRole('textbox', { name: 'Filter' })).toBe(input)
    expect(input.value).toBe('kept')
  } finally {
    unmount()
    await ui.changeLanguage(previousLanguage)
  }
})
