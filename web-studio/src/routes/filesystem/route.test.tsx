// @vitest-environment jsdom

import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { ComponentType, PropsWithChildren } from 'react'
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest'

import { Route } from '#/routes/filesystem/route'

const mocks = vi.hoisted(() => ({
  provider: 'opensource',
  uploadProvider: vi.fn(),
  preview: vi.fn(),
  agent: vi.fn(),
  terminal: vi.fn(),
  fetchFsStat: vi.fn(),
  invalidateList: vi.fn(),
  navigate: vi.fn(),
  dataManagement: vi.fn(),
  refreshLabel: 'explorer.refresh',
  list: vi.fn(),
  search: {} as { file?: string; panel?: 'agent' | 'terminal'; uri?: string },
}))

vi.mock('@tanstack/react-router', async (importOriginal) => {
  const actual = await importOriginal()
  return {
    ...actual,
    getRouteApi: () => ({ useSearch: () => mocks.search }),
    createFileRoute: () => (options: Record<string, unknown>) => ({
      ...options,
      fullPath: '/filesystem',
      options,
      useSearch: () => mocks.search,
    }),
    useNavigate: () => mocks.navigate,
  }
})

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}))

vi.mock('#/features/connection/hooks/use-studio-service', () => ({
  useStudioService: () => ({ provider: mocks.provider, ready: true }),
}))
vi.mock('#/features/connection/hooks/use-app-connection', () => ({
  useAppConnection: () => ({ identityScopeKey: 'test' }),
}))

vi.mock(
  '#/features/workbench/resources/hooks/viking-fm',
  async (importOriginal) => ({
    ...(await importOriginal<Record<string, unknown>>()),
    useInvalidateVikingFs: () => ({ invalidateList: mocks.invalidateList }),
  }),
)

vi.mock('#/features/workbench/resources/lib/api', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  fetchFsStat: mocks.fetchFsStat,
}))

vi.mock('#/shared/api/ov-client/index', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getFsLs: mocks.list,
}))

vi.mock('#/features/workbench/resources/hooks/use-resource-upload', () => ({
  ResourceUploadProvider: ({
    children,
    enabled,
  }: PropsWithChildren<{ enabled: boolean }>) => {
    mocks.uploadProvider(enabled)
    return children
  },
  useResourceUpload: () => ({
    activeTaskCount: 0,
    hasActiveTasks: false,
    isRefreshingTasks: false,
    refreshTasks: vi.fn(),
    tasks: [],
  }),
}))

vi.mock('#/features/workbench/resources/components/lazy-file-preview', () => ({
  LazyFilePreview: (props: {
    file: { uri: string } | null
    readOnly?: boolean
    defaultReadLimit?: number
  }) => {
    mocks.preview(props)
    return <div data-testid="preview">{props.file?.uri}</div>
  },
}))

vi.mock(
  '#/features/workbench/filesystem/components/context-explorer',
  async (importOriginal) => ({
    ...(await importOriginal<Record<string, unknown>>()),
    PanelTab: ({ label }: { label: string }) => (
      <button type="button" role="tab">
        {label}
      </button>
    ),
    FilesystemResizeHandle: () => null,
  }),
)

vi.mock('#/features/workbench/filesystem/components/agent-panel', () => ({
  AgentPanel: mocks.agent,
}))
vi.mock('#/features/workbench/filesystem/components/terminal-panel', () => ({
  TerminalPanel: mocks.terminal,
}))
vi.mock(
  '#/features/workbench/filesystem/components/data-management-dialog',
  () => ({
    DataManagementDialog: (props: { uri: string; isDirectory: boolean }) => {
      mocks.dataManagement(props)
      return <div data-testid="data-management-uri">{props.uri}</div>
    },
  }),
)
vi.mock('#/features/workbench/resources/components/find-palette', () => ({
  FindPalette: () => null,
}))

const FilesystemRoute = Route.options.component as ComponentType & {
  preload?: () => Promise<void>
}
function renderRoute() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  })
  return render(<FilesystemRoute />, {
    wrapper: ({ children }) => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    ),
  })
}

const firstFile = 'viking://user/default/memories/first.md'
const secondFile = 'viking://user/default/memories/second.md'
const parentDirectory = 'viking://user/default/memories/'

describe('filesystem context tree refresh', () => {
  beforeAll(async () => {
    await FilesystemRoute.preload?.()
  })

  afterEach(cleanup)

  beforeEach(() => {
    mocks.list.mockReset().mockResolvedValue({
      status: 200,
      headers: {},
      data: { status: 'ok', result: [] },
    })
    mocks.provider = 'opensource'
    mocks.uploadProvider.mockClear()
    mocks.preview.mockClear()
    mocks.agent.mockReset().mockReturnValue(null)
    mocks.terminal.mockReset().mockReturnValue(null)
    mocks.search = { file: firstFile, uri: parentDirectory }
    mocks.fetchFsStat.mockReset()
    mocks.invalidateList.mockReset().mockResolvedValue(undefined)
    mocks.navigate.mockReset()
    mocks.dataManagement.mockReset()
  })

  it('applies the tree menu choice to expanded directories and restores it on remount', async () => {
    const uri = 'viking://resources/'
    const subdirectory = uri + 'project/'
    mocks.search = { file: subdirectory + 'note.md', uri: subdirectory }
    const older = { name: 'a.md', mod_time: '2026-01-01' }
    const newer = { name: 'z.md', mod_time: '2026-02-01' }
    mocks.list.mockImplementation(({ query }) => {
      const contents: Partial<Record<string, unknown[]>> = {
        'viking://': [{ name: 'resources', uri, is_dir: true }],
        [uri]: [{ name: 'project', uri: subdirectory, is_dir: true }],
        [subdirectory]:
          query.sort_order === 'asc' ? [older, newer] : [newer, older],
      }
      return {
        status: 200,
        headers: {},
        data: { status: 'ok', result: contents[query.uri] ?? [] },
      }
    })
    const menu = () =>
      fireEvent.click(
        screen.getByRole('button', { name: 'explorer.sort.title' }),
      )
    const radio = (id: string) =>
      screen.findByRole('menuitemradio', { name: 'explorer.sort.' + id })
    localStorage.setItem('openviking.filesystem.treeSort', 'invalid json')
    const view = renderRoute()
    menu()
    expect((await radio('mtimeDesc')).getAttribute('aria-checked')).toBe('true')
    for (const [id, sortBy, sortOrder] of [
      ['mtimeAsc', 'mtime', 'asc'],
      ['nameDesc', 'name', 'desc'],
      ['nameAsc', 'name', 'asc'],
    ]) {
      fireEvent.click(await radio(id))
      await waitFor(() => {
        for (const directory of [uri, subdirectory]) {
          expect(mocks.list).toHaveBeenCalledWith({
            query: expect.objectContaining({
              uri: directory,
              sort_by: sortBy,
              sort_order: sortOrder,
              node_limit: 200,
            }),
          })
        }
      })
      await waitFor(() => {
        const files = screen.getAllByRole('button', { name: /^(a|z)\.md$/ })
        expect(files.map((button) => button.textContent)).toEqual(
          sortOrder === 'asc' ? ['a.md', 'z.md'] : ['z.md', 'a.md'],
        )
      })
      menu()
    }
    view.unmount()
    renderRoute()
    menu()
    expect((await radio('nameAsc')).getAttribute('aria-checked')).toBe('true')
    localStorage.removeItem('openviking.filesystem.treeSort')
  })

  it('offers OVPack for the parent resource directory while a file is selected', async () => {
    mocks.search = {
      file: 'viking://resources/preferences/response-tone.md',
      uri: 'viking://resources/preferences/',
    }
    renderRoute()

    await userEvent.click(
      screen.getByRole('button', { name: 'dataManagement:transferTitle' }),
    )
    expect(screen.getByTestId('data-management-uri').textContent).toBe(
      'viking://resources/preferences/',
    )
    expect(mocks.dataManagement.mock.lastCall?.[0].isDirectory).toBe(true)
  })

  it('offers OVPack on hosted resource directories too', async () => {
    mocks.provider = 'volcengine'
    mocks.search = {
      file: 'viking://resources/preferences/response-tone.md',
      uri: 'viking://resources/preferences/',
    }
    renderRoute()

    await userEvent.click(
      screen.getByRole('button', { name: 'dataManagement:transferTitle' }),
    )
    expect(screen.getByTestId('data-management-uri').textContent).toBe(
      'viking://resources/preferences/',
    )
    expect(mocks.dataManagement.mock.lastCall?.[0].isDirectory).toBe(true)
  })

  it('shows only the CLI tab for hosted reads while keeping local tools unavailable', async () => {
    mocks.provider = 'volcengine'
    mocks.search = { file: firstFile, panel: 'agent', uri: parentDirectory }
    renderRoute()
    await userEvent.click(
      screen.getByRole('button', { name: 'dataManagement:historyTitle' }),
    )
    expect(screen.getByTestId('data-management-uri').textContent).toBe(
      firstFile,
    )
    expect(
      screen.queryByRole('button', { name: 'dataManagement:transferTitle' }),
    ).toBeNull()
    expect(screen.getByTestId('preview').textContent).toBe(firstFile)
    expect(mocks.preview.mock.lastCall?.[0].readOnly).not.toBe(true)
    expect(mocks.preview.mock.lastCall?.[0].defaultReadLimit).toBe(10000)
    expect(mocks.uploadProvider.mock.lastCall?.[0]).toBe(false)
    expect(mocks.agent).not.toHaveBeenCalled()
    expect(mocks.terminal).toHaveBeenCalled()
    expect(mocks.agent).not.toHaveBeenCalled()
    expect(screen.getAllByRole('tab')).toHaveLength(1)
    expect(screen.getByRole('tab', { name: 'tabs.terminal' })).toBeTruthy()
    expect(screen.queryByRole('tab', { name: 'tabs.agent' })).toBeNull()
    expect(screen.queryByText('addResource.title')).toBeNull()
  })

  it('clears a deleted selected file from the preview and URL search', async () => {
    mocks.fetchFsStat.mockRejectedValue({ statusCode: 404 })
    renderRoute()

    await userEvent.click(
      await screen.findByRole('button', { name: mocks.refreshLabel }),
    )

    await waitFor(() => {
      expect(screen.getByTestId('preview').textContent).toBe('')
    })
    expect(mocks.invalidateList.mock.calls[0]).toEqual([])
    expect(mocks.fetchFsStat).toHaveBeenCalledWith(firstFile, {
      throwOnError: true,
    })
    const navigation = mocks.navigate.mock.calls[0][0]
    expect(
      navigation.search({ file: firstFile, uri: parentDirectory }),
    ).toEqual({ uri: parentDirectory })
  })

  it('does not clear a newer selection when the old file stat finishes late', async () => {
    let rejectStat: (error: unknown) => void = () => undefined
    mocks.fetchFsStat.mockReturnValue(
      new Promise((_, reject) => {
        rejectStat = reject
      }),
    )
    const { rerender } = renderRoute()

    await userEvent.click(
      await screen.findByRole('button', { name: mocks.refreshLabel }),
    )
    await waitFor(() => {
      expect(mocks.fetchFsStat).toHaveBeenCalledOnce()
    })

    mocks.search = { file: secondFile, uri: parentDirectory }
    rerender(<FilesystemRoute />)
    await waitFor(() => {
      expect(screen.getByTestId('preview').textContent).toBe(secondFile)
    })

    await act(async () => {
      rejectStat({ statusCode: 404 })
    })

    expect(screen.getByTestId('preview').textContent).toBe(secondFile)
    expect(mocks.navigate).not.toHaveBeenCalled()
  })
})
