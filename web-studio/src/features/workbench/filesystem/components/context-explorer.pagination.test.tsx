// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { ContextTree } from './context-explorer'

const { getFsLsMock } = vi.hoisted(() => ({ getFsLsMock: vi.fn() }))

vi.mock('#/shared/api/ov-client/index', async (importOriginal) => ({
  ...(await importOriginal()),
  getFsLs: getFsLsMock,
}))

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}))

const directoryUri = 'viking://resources/'
const entries = [
  { name: '.abstract.md', uri: `${directoryUri}.abstract.md`, isDir: false },
  { name: '.overview.md', uri: `${directoryUri}.overview.md`, isDir: false },
  ...Array.from({ length: 320 }, (_, index) => {
    const name = `skill-${String(index + 1).padStart(3, '0')}.md`
    return { name, uri: `${directoryUri}${name}`, isDir: false }
  }),
]

function response(result: unknown[], hasMore = false) {
  return {
    data: { status: 'ok', result, has_more: hasMore },
    headers: {},
    status: 200,
  }
}

const clients: QueryClient[] = []

function renderTree(rootUri = 'viking://') {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  })
  clients.push(client)
  const tree = (uri: string) => (
    <QueryClientProvider client={client}>
      <ContextTree
        rootUri={uri}
        currentUri={uri}
        expandedKeys={new Set([directoryUri])}
        onExpandedKeysChange={vi.fn()}
        onSelectDirectory={vi.fn()}
        onSelectFile={vi.fn()}
      />
    </QueryClientProvider>
  )
  const view = render(tree(rootUri))
  return { client, changeRoot: (uri: string) => view.rerender(tree(uri)) }
}

beforeEach(() => {
  getFsLsMock.mockReset()
  getFsLsMock.mockImplementation(async ({ query }) => {
    if (query.uri === 'viking://') {
      return response([{ name: 'resources', uri: directoryUri, isDir: true }])
    }
    const offset = query.offset ?? 0
    const end = offset + query.node_limit
    return response(entries.slice(offset, end), end < entries.length)
  })
})

afterEach(() => {
  cleanup()
  for (const client of clients.splice(0)) client.clear()
})

describe('ContextTree listing pages', () => {
  it.each(['viking://', directoryUri])(
    'makes all 320 files reachable from %s, counting hidden entries in the offset',
    async (rootUri) => {
      const user = userEvent.setup()
      const { client } = renderTree(rootUri)
      await screen.findByText('skill-001.md')
      expect(screen.queryByText('skill-320.md')).toBeNull()
      expect(screen.queryByText('.abstract.md')).toBeNull()

      await user.click(screen.getByText('explorer.loadMore'))
      await screen.findByText('skill-320.md')
      expect(screen.getAllByText(/^skill-\d+\.md$/)).toHaveLength(320)
      expect(screen.queryByText('explorer.loadMore')).toBeNull()
      expect(getFsLsMock).toHaveBeenCalledWith({
        query: expect.objectContaining({ uri: directoryUri, offset: 200 }),
      })

      const page = getFsLsMock.getMockImplementation()!
      getFsLsMock.mockImplementation(async (request) => {
        const result = await page(request)
        if (request.query.uri === directoryUri && request.query.offset === 0) {
          result.data.result[2] = { ...entries[2], name: 'updated-skill.md' }
        }
        return result
      })
      await client.invalidateQueries({ queryKey: ['viking-fs-ls'] })
      await screen.findByText('updated-skill.md')
      expect(screen.queryByText('skill-001.md')).toBeNull()
      expect(screen.getByText('skill-320.md')).toBeTruthy()
    },
  )

  it.each(['viking://', directoryUri])(
    'keeps the first page after a paging failure at %s and retries',
    async (rootUri) => {
      const user = userEvent.setup()
      const page = getFsLsMock.getMockImplementation()!
      let fail = true
      getFsLsMock.mockImplementation(async (request) => {
        if (request.query.offset === 200 && fail) {
          fail = false
          throw new Error('offline')
        }
        return page(request)
      })
      renderTree(rootUri)
      await screen.findByText('skill-001.md')
      await user.click(screen.getByText('explorer.loadMore'))
      await screen.findByText('explorer.retry')
      expect(screen.getByText('skill-001.md')).toBeTruthy()
      await user.click(screen.getByText('explorer.retry'))
      await screen.findByText('skill-320.md')
      expect(screen.getAllByText(/^skill-\d+\.md$/)).toHaveLength(320)
    },
  )

  it('does not carry loaded pages into a different root URI', async () => {
    const user = userEvent.setup()
    const page = getFsLsMock.getMockImplementation()!
    getFsLsMock.mockImplementation(async (request) =>
      request.query.uri === 'viking://user/other/'
        ? response([{ name: 'other.md', uri: 'viking://user/other/other.md' }])
        : page(request),
    )
    const { changeRoot } = renderTree(directoryUri)
    await screen.findByText('skill-001.md')
    await user.click(screen.getByText('explorer.loadMore'))
    await screen.findByText('skill-320.md')
    changeRoot('viking://user/other')
    await screen.findByRole('button', { name: 'other.md' })
    await waitFor(() => {
      expect(screen.queryByText('skill-001.md')).toBeNull()
      expect(screen.queryByText('skill-320.md')).toBeNull()
    })
  })
})
