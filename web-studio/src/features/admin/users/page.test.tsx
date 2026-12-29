// @vitest-environment jsdom
import { UserManagementPanel } from '#/features/admin/users/page'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { AdminUser } from '#/shared/api/admin'

const mocks = vi.hoisted(() => ({
  create: vi.fn(),
  regenerate: vi.fn(),
  switchIdentity: vi.fn(),
  result: vi.fn(),
  navigate: vi.fn(),
  connection: {
    baseUrl: 'http://ov.test',
    accountId: 'team',
    userId: 'manager',
    apiKey: 'my-key',
    adminApiKey: 'admin-key',
  },
  connectionRole: 'admin',
  serverMode: 'api_key',
  users: [] as AdminUser[],
}))
vi.mock('#/features/connection/hooks/use-app-connection', () => ({
  useAppConnection: () => ({
    connection: mocks.connection,
    connectionRole: mocks.connectionRole,
    serverMode: mocks.serverMode,
    serverHealth: {
      role: mocks.connectionRole,
      account_id: 'team',
      user_id: 'owner',
    },
    isConnectionRoleLoading: false,
    setGeneratedCredential: mocks.result,
    switchIdentity: mocks.switchIdentity,
  }),
}))
vi.mock('#/shared/api/admin', async (original) => ({
  ...(await original<Record<string, unknown>>()),
  createAdminUser: mocks.create,
  regenerateAdminUserKey: mocks.regenerate,
  fetchAdminUsersPage: async () => ({
    users: mocks.users,
    total: mocks.users.length,
    accountTotal: mocks.users.length,
    managerCount: 2,
    keyCount: 0,
  }),
  fetchAdminGroups: async () => [],
}))
vi.mock('#/features/admin/users/components/add-user-dialog', () => ({
  AddUserDialog: ({
    open,
    onCreate,
  }: {
    open: boolean
    onCreate: (input: unknown) => void
  }) =>
    open ? (
      <button
        onClick={() =>
          onCreate({ accountId: 'team', userId: 'teammate', role: 'user' })
        }
      >
        confirm-create
      </button>
    ) : null,
}))
vi.mock('@tanstack/react-router', () => ({
  Link: ({ children }: { children: React.ReactNode }) => <a>{children}</a>,
  useNavigate: () => mocks.navigate,
  Outlet: () => null,
}))
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}))
afterEach(() => {
  cleanup()
  vi.clearAllMocks()
})
beforeEach(() => {
  mocks.connection.apiKey = 'my-key'
  mocks.connectionRole = 'admin'
  mocks.serverMode = 'api_key'
  mocks.users = []
})

it.each([
  ['Root-only', 'root', 'api_key', '', false],
  ['Account Admin data key', 'admin', 'api_key', 'my-key', true],
  ['trusted asserted user', 'root', 'trusted', '', true],
  ['control key owner', 'admin', 'api_key', 'my-key', false, 'owner'],
  ['other admin', 'admin', 'api_key', 'my-key', false, 'other-admin'],
] as const)(
  'marks the data identity and protects active credentials for %s',
  async (_, role, serverMode, apiKey, current, userId: string = 'manager') => {
    mocks.connectionRole = role
    mocks.serverMode = serverMode
    mocks.connection.apiKey = apiKey
    mocks.users = [
      {
        accountId: 'team',
        userId,
        role: userId === 'manager' ? 'user' : 'admin',
        apiKey: 'member-key',
      },
    ]
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    })
    render(
      <QueryClientProvider client={client}>
        <UserManagementPanel />
      </QueryClientProvider>,
    )
    await screen.findByText(userId)
    expect(Boolean(screen.queryByText('actions.currentIdentity'))).toBe(current)
    expect(
      Boolean(
        screen.queryByRole('columnheader', {
          name: 'appShell:userManagement.apiKeys',
        }),
      ),
    ).toBe(serverMode !== 'trusted')
    fireEvent.click(
      screen.getByRole('button', {
        name: 'appShell:userManagement.userActions',
      }),
    )
    expect(
      screen
        .getByRole('menuitem', { name: 'actions.removeUser' })
        .getAttribute('aria-disabled') === 'true',
    ).toBe(current || userId === 'owner')
    expect(
      Boolean(
        screen.queryByRole('menuitem', { name: 'actions.switchIdentity' }),
      ),
    ).toBe(!current)
    if (!current) {
      fireEvent.click(
        screen.getByRole('menuitem', { name: 'actions.switchIdentity' }),
      )
      await waitFor(() =>
        expect(mocks.switchIdentity).toHaveBeenCalledWith(
          expect.objectContaining({ userId, apiKey: 'member-key' }),
        ),
      )
    }
    client.clear()
  },
)
it.each([
  ['applies it for the current data user', 'my-key', true],
  ['only shows it while Root has no data key', '', false],
])('regenerates a key and %s', async (_, apiKey, applied) => {
  mocks.connectionRole = 'root'
  mocks.connection.apiKey = apiKey
  mocks.users = [{ accountId: 'team', userId: 'manager', role: 'user' }]
  const result = { accountId: 'team', userId: 'manager', apiKey: 'new-key' }
  mocks.regenerate.mockResolvedValue(result)
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  })
  render(
    <QueryClientProvider client={client}>
      <UserManagementPanel />
    </QueryClientProvider>,
  )
  fireEvent.click(
    await screen.findByRole('button', {
      name: 'appShell:userManagement.userActions',
    }),
  )
  fireEvent.click(screen.getByRole('menuitem', { name: 'actions.regenerate' }))
  fireEvent.click(
    await screen.findByRole('button', { name: 'actions.regenerate' }),
  )
  await waitFor(() => expect(mocks.result).toHaveBeenCalledWith(result))
  await waitFor(() =>
    expect(mocks.switchIdentity).toHaveBeenCalledTimes(applied ? 1 : 0),
  )
  if (applied)
    expect(mocks.switchIdentity).toHaveBeenCalledWith(
      expect.objectContaining(result),
    )
  client.clear()
})
it('creates a teammate and shows their credential without replacing the administrator data identity or navigating', async () => {
  const result = {
    accountId: 'team',
    userId: 'teammate',
    apiKey: 'teammate-key',
  }
  mocks.create.mockResolvedValue(result)
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  })
  render(
    <QueryClientProvider client={client}>
      <UserManagementPanel />
    </QueryClientProvider>,
  )
  fireEvent.click(
    screen.getByRole('button', { name: 'appShell:userManagement.addMember' }),
  )
  fireEvent.click(screen.getByRole('button', { name: 'confirm-create' }))
  await waitFor(() => expect(mocks.result).toHaveBeenCalledWith(result))
  expect(mocks.switchIdentity).not.toHaveBeenCalled()
  expect(mocks.navigate).not.toHaveBeenCalled()
  expect(mocks.create).toHaveBeenCalledWith(
    expect.objectContaining({ apiKey: 'admin-key' }),
    expect.objectContaining({ userId: 'teammate' }),
  )
  client.clear()
})
