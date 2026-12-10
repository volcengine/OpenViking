// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import { HomePage } from './page'

const state = vi.hoisted(() => ({
  role: 'user',
  serverMode: 'api_key',
  apiKey: 'user-key',
  adminApiKey: 'control-key',
  accountId: 'workspace',
  userId: 'alice',
  summary: vi.fn(),
  tokens: vi.fn(),
  commits: vi.fn(),
}))

vi.mock('#/features/connection/hooks/use-app-connection', () => ({
  useAppConnection: () => ({
    connection: {
      accountId: state.accountId,
      baseUrl: 'http://service.test',
      userId: state.userId,
      apiKey: state.apiKey,
      adminApiKey: state.adminApiKey,
    },
    connectionRole: state.role,
    serverMode: state.serverMode,
  }),
}))
vi.mock('#/features/connection/hooks/use-admin-space-headers', () => ({
  useAdminSpaceHeaders: () => ({
    scopeKey: 'alice',
    isLoading: false,
  }),
}))
vi.mock('#/features/workbench/home/lib/api', () => ({
  fetchConsoleDashboardSummary: state.summary,
  fetchConsoleTokenSeries: state.tokens,
  fetchConsoleContextCommits: state.commits,
}))
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}))
vi.mock('@tanstack/react-router', () => ({
  Link: ({ to, children }: { to: string; children: React.ReactNode }) => (
    <a href={to}>{children}</a>
  ),
}))

beforeEach(() => {
  state.role = 'user'
  state.serverMode = 'api_key'
  state.apiKey = 'user-key'
  state.adminApiKey = 'control-key'
  state.accountId = 'workspace'
  state.userId = 'alice'
  vi.stubGlobal('matchMedia', () => ({ matches: true }))
})

afterEach(() => {
  cleanup()
  vi.clearAllMocks()
  vi.unstubAllGlobals()
})

function renderUsage() {
  const client = new QueryClient()
  render(
    <QueryClientProvider client={client}>
      <HomePage />
    </QueryClientProvider>,
  )
}

it('loads personal usage through the existing data credential', async () => {
  state.role = 'user'
  state.summary.mockResolvedValue({ context_counts: { total: 19 } })
  state.tokens.mockResolvedValue({ items: [] })
  state.commits.mockResolvedValue({ items: [] })
  renderUsage()

  expect(screen.getByRole('heading', { name: 'myUsage' })).toBeTruthy()
  expect(await screen.findByText('19')).toBeTruthy()
  await waitFor(() => {
    expect(state.summary).toHaveBeenCalledWith(undefined)
    expect(state.tokens).toHaveBeenCalledWith(undefined)
    expect(state.commits).toHaveBeenCalledWith(undefined)
  })
})

it('loads workspace usage with the current account admin data credential', async () => {
  state.role = 'admin'
  state.apiKey = 'account-admin-key'
  state.summary.mockResolvedValue({ context_counts: { total: 42 } })
  state.tokens.mockResolvedValue({ items: [] })
  state.commits.mockResolvedValue({ items: [] })
  renderUsage()

  expect(screen.getByRole('heading', { name: 'workspaceUsage' })).toBeTruthy()
  expect(await screen.findByText('42')).toBeTruthy()
  expect(state.summary).toHaveBeenCalledWith(undefined)
  expect(state.tokens).toHaveBeenCalledWith(undefined)
  expect(state.commits).toHaveBeenCalledWith(undefined)
})

it.each([
  ['admin', ''],
  ['root', 'root-key'],
])(
  'links %s without an account admin data credential to the admin dashboard',
  (role, apiKey) => {
    state.role = role
    state.apiKey = apiKey
    renderUsage()

    expect(screen.getByText('personalUsageManagementScope')).toBeTruthy()
    expect(
      screen
        .getByRole('link', { name: 'viewWorkspaceUsage' })
        .getAttribute('href'),
    ).toBe('/admin/dashboard')
    expect(state.summary).not.toHaveBeenCalled()
    expect(state.tokens).not.toHaveBeenCalled()
    expect(state.commits).not.toHaveBeenCalled()
  },
)

it('loads workspace usage in dev mode without API keys', async () => {
  state.serverMode = 'dev'
  state.role = 'root'
  state.apiKey = ''
  state.adminApiKey = ''
  state.summary.mockResolvedValue({ context_counts: { total: 7 } })
  state.tokens.mockResolvedValue({ items: [] })
  state.commits.mockResolvedValue({ items: [] })
  renderUsage()

  expect(screen.getByRole('heading', { name: 'workspaceUsage' })).toBeTruthy()
  expect(await screen.findByText('7')).toBeTruthy()
  expect(state.summary).toHaveBeenCalledWith(undefined)
})

it('loads workspace usage for an asserted trusted admin using the Root key', async () => {
  state.serverMode = 'trusted'
  state.role = 'admin'
  state.apiKey = ''
  state.adminApiKey = 'trusted-root-key'
  state.summary.mockResolvedValue({ context_counts: { total: 31 } })
  state.tokens.mockResolvedValue({ items: [] })
  state.commits.mockResolvedValue({ items: [] })
  renderUsage()

  expect(screen.getByRole('heading', { name: 'workspaceUsage' })).toBeTruthy()
  expect(await screen.findByText('31')).toBeTruthy()
  expect(state.summary).toHaveBeenCalledWith(undefined)
})

it('links a trusted root connection without a selected data user to the admin dashboard', () => {
  state.serverMode = 'trusted'
  state.role = 'root'
  state.apiKey = ''
  state.adminApiKey = 'trusted-root-key'
  state.userId = ''
  renderUsage()

  expect(screen.getByText('personalUsageManagementScope')).toBeTruthy()
  expect(
    screen
      .getByRole('link', { name: 'viewWorkspaceUsage' })
      .getAttribute('href'),
  ).toBe('/admin/dashboard')
  expect(state.summary).not.toHaveBeenCalled()
})
