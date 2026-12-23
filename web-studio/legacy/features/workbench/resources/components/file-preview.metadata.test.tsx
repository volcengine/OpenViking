// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, render, screen, waitFor } from '@testing-library/react'
import type { PropsWithChildren, ReactElement } from 'react'
import { afterEach, expect, it, vi } from 'vitest'

import { FilePreview } from '#legacy/features/workbench/resources/components/file-preview'
import { FindPalette } from '#legacy/features/workbench/resources/components/find-palette'
import { normalizeFsEntry } from '#legacy/shared/lib/viking-fs'
import type { VikingFsEntry } from '#legacy/shared/types/viking-fs'

const api = vi.hoisted(() => ({
  fetchFileContent: vi.fn(),
  fetchFsList: vi.fn(),
  fetchFsStat: vi.fn(),
}))

vi.mock('#legacy/features/workbench/resources/lib/api', () => api)
vi.mock('#legacy/shared/ui/scroll-area', () => ({
  ScrollArea: ({ children }: PropsWithChildren) => <div>{children}</div>,
}))
// Exercise the palette after its debounce without waiting on a timer.
vi.mock('#legacy/shared/hooks/use-debounced-value', () => ({
  useDebouncedValue: (value: unknown) => value,
}))
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}))

const scopeUri = 'viking://resources/wiki/'
const markdown: VikingFsEntry = {
  abstract: '',
  isDir: false,
  modTime: '',
  modTimestamp: null,
  name: 'index.md',
  size: '',
  sizeBytes: null,
  uri: scopeUri + 'index.md',
}
const modTime = '2026-09-01 10:30'
const markdownBody = { content: 'Memory body', truncated: false }

function deferStat() {
  let finishStat!: (entry: VikingFsEntry) => void
  api.fetchFsStat.mockReturnValue(
    new Promise<VikingFsEntry>((resolve) => {
      finishStat = resolve
    }),
  )
  return finishStat
}

function renderPreview(element: ReactElement) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  })
  const view = render(element, {
    wrapper: ({ children }) => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    ),
  })
  return { client, rerender: view.rerender }
}

afterEach(() => {
  cleanup()
  vi.resetAllMocks()
})

it('keeps the listed size after stat returns no metadata', async () => {
  const file = { ...markdown, sizeBytes: 321 }
  const preview = () => <FilePreview file={file} onClose={vi.fn()} />
  const finishStat = deferStat()
  api.fetchFileContent.mockResolvedValue(markdownBody)
  const { client, rerender } = renderPreview(preview())

  expect(await screen.findByText(markdownBody.content)).toBeDefined()
  expect(api.fetchFsStat).toHaveBeenCalledWith(file.uri)
  await act(async () => finishStat(markdown))
  await waitFor(() => expect(client.isFetching()).toBe(0))
  rerender(preview())

  expect(screen.getByText('321 B')).toBeDefined()
  expect(api.fetchFileContent).toHaveBeenCalledTimes(1)
})

it('fills the palette preview timestamp without losing zero bytes or refetching Markdown', async () => {
  const file = normalizeFsEntry(
    { name: markdown.name, uri: markdown.uri, size: 0, modTime: '-' },
    scopeUri,
  )
  api.fetchFsList.mockResolvedValue({ uri: scopeUri, entries: [file] })
  const finishStat = deferStat()
  api.fetchFileContent.mockResolvedValue(markdownBody)

  renderPreview(
    <FindPalette
      open
      scopeUri={scopeUri}
      onClose={vi.fn()}
      onNavigate={vi.fn()}
      onNavigateDir={vi.fn()}
    />,
  )

  expect(await screen.findByText(markdownBody.content)).toBeDefined()
  await act(async () => finishStat({ ...markdown, modTime }))

  expect(await screen.findByText('0 B · ' + modTime)).toBeDefined()
  expect(api.fetchFileContent).toHaveBeenCalledTimes(1)
})

it('reads JSON once after checking its metadata', async () => {
  const json = {
    ...markdown,
    name: 'index.json:12',
    uri: scopeUri + 'index.json',
    sizeBytes: 321,
  }
  const finishStat = deferStat()
  api.fetchFileContent.mockResolvedValue({ content: '', truncated: false })
  renderPreview(<FilePreview file={json} onClose={vi.fn()} />)

  expect(api.fetchFileContent).not.toHaveBeenCalled()
  await act(async () => finishStat({ ...json, modTime }))
  expect(await screen.findByText('321 B · ' + modTime)).toBeDefined()
  await waitFor(() => expect(api.fetchFileContent).toHaveBeenCalledTimes(1))
})
