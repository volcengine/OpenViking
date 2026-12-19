// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, render, screen } from '@testing-library/react'
import type { PropsWithChildren } from 'react'
import { afterEach, expect, it, vi } from 'vitest'

import { FilePreview } from '#legacy/features/workbench/resources/components/file-preview'
import type { VikingFsEntry } from '#legacy/shared/types/viking-fs'

const api = vi.hoisted(() => ({
  fetchFileContent: vi.fn(),
  fetchFsStat: vi.fn(),
}))

vi.mock('#legacy/features/workbench/resources/lib/api', () => api)
vi.mock('#legacy/shared/ui/scroll-area', () => ({
  ScrollArea: ({ children }: PropsWithChildren) => <div>{children}</div>,
}))
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}))

const base: VikingFsEntry = {
  abstract: '',
  isDir: false,
  modTime: '',
  modTimestamp: null,
  name: 'index.md',
  overview: '',
  size: '',
  sizeBytes: null,
  uri: 'viking://resources/wiki/index.md',
}

function renderPreview(file: VikingFsEntry) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  })
  render(
    <QueryClientProvider client={client}>
      <FilePreview file={file} onClose={vi.fn()} />
    </QueryClientProvider>,
  )
}

afterEach(() => {
  cleanup()
  vi.resetAllMocks()
})

it('fills the missing Markdown metadata without delaying or refetching its body', async () => {
  let finishStat!: (entry: VikingFsEntry) => void
  api.fetchFsStat.mockReturnValue(
    new Promise<VikingFsEntry>((resolve) => {
      finishStat = resolve
    }),
  )
  api.fetchFileContent.mockResolvedValue({
    content: 'Memory body',
    truncated: false,
  })
  renderPreview(base)

  expect(await screen.findByText('Memory body')).toBeDefined()
  expect(api.fetchFsStat).toHaveBeenCalledExactlyOnceWith(base.uri)
  await act(async () => {
    finishStat({ ...base, sizeBytes: 321, modTime: '2026-09-01 10:30' })
  })
  expect(await screen.findByText('321 B · 2026-09-01 10:30')).toBeDefined()
  expect(screen.getByText('Memory body')).toBeDefined()
  expect(api.fetchFileContent).toHaveBeenCalledTimes(1)
})

it('still checks file size before automatically reading JSON', async () => {
  const json = {
    ...base,
    name: 'index.json',
    uri: base.uri.replace('.md', '.json'),
  }
  api.fetchFsStat.mockResolvedValue({
    ...json,
    sizeBytes: 3 * 1024 * 1024,
    modTime: '2026-09-01 10:30',
  })
  renderPreview(json)

  expect(await screen.findByText(/2026-09-01 10:30/)).toBeDefined()
  expect(api.fetchFsStat).toHaveBeenCalledExactlyOnceWith(json.uri)
  expect(api.fetchFileContent).not.toHaveBeenCalled()
})
