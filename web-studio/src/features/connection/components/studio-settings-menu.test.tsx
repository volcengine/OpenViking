// @vitest-environment jsdom
import { StudioSettingsMenu } from '#/features/connection/components/studio-settings-menu'
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

const state = vi.hoisted(() => ({
  connection: {
    baseUrl: 'http://service.test',
    accountId: 'team',
    userId: 'alice',
    apiKey: 'user-key',
    adminApiKey: 'root-key',
    authMode: 'api_key' as 'api_key' | 'dev' | 'trusted' | 'oidc' | 'ldap',
  },
  otherConnection: {
    baseUrl: 'http://service.test',
    accountId: 'team',
    userId: 'bob',
    apiKey: 'user-key',
    adminApiKey: 'root-key',
    authMode: 'api_key' as 'api_key' | 'dev' | 'trusted' | 'oidc' | 'ldap',
  },
  serverMode: 'api_key' as 'api_key' | 'dev' | 'trusted' | 'oidc' | 'ldap',
  activateProfile: vi.fn(),
  changeLanguage: vi.fn(),
  setTheme: vi.fn(),
  role: 'root',
}))
vi.mock('#/features/connection/hooks/use-app-connection', () => ({
  useAppConnection: () => ({
    connection: state.connection,
    profiles: [
      { id: 'active', name: 'Alice', connection: state.connection },
      {
        id: 'other',
        name: 'Bob',
        connection: state.otherConnection,
      },
    ],
    activeProfileId: 'active',
    activateProfile: state.activateProfile,
    serverMode: state.serverMode,
    serverHealth: { auth_mode: state.serverMode },
    connectionRole: state.role,
  }),
}))
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) => key,
    i18n: { language: 'en', changeLanguage: state.changeLanguage },
  }),
}))
vi.mock('next-themes', () => ({
  useTheme: () => ({ setTheme: state.setTheme, resolvedTheme: 'light' }),
}))
vi.mock('@tanstack/react-router', () => ({
  Link: ({
    to,
    children,
    ...props
  }: {
    to: string
    children: React.ReactNode
    onClick?: React.MouseEventHandler<HTMLAnchorElement>
    className?: string
  }) => (
    <a href={to} {...props}>
      {children}
    </a>
  ),
}))
beforeEach(() => {
  localStorage.clear()
  state.connection.baseUrl = 'http://service.test'
  state.connection.apiKey = 'user-key'
  state.connection.adminApiKey = 'root-key'
  state.connection.userId = 'alice'
  state.connection.authMode = 'api_key'
  state.otherConnection = {
    ...state.connection,
    userId: 'bob',
  }
  state.serverMode = 'api_key'
  state.role = 'root'
  vi.clearAllMocks()
})
afterEach(cleanup)
function openMenu(managementMode = false) {
  render(<StudioSettingsMenu managementMode={managementMode} />)
  fireEvent.click(screen.getByRole('button', { name: 'studioSettings.open' }))
  expect(screen.getByText('studioSettings.apiKeySignIn')).toBeTruthy()
  expect(
    screen.queryByRole('group', { name: 'studioSettings.connections' }),
  ).toBeNull()
  fireEvent.click(
    screen.getByRole('button', { name: 'studioSettings.switchAccount' }),
  )
}
it('shows saved local connections and preferences without exposing credentials', () => {
  openMenu()
  expect(screen.getByRole('link', { name: 'home:myUsage' })).toBeTruthy()
  expect(
    screen.queryByRole('link', { name: 'navigation.monitoring.title' }),
  ).toBeNull()
  const profiles = within(
    screen.getByRole('group', { name: 'studioSettings.connections' }),
  )
  expect(
    profiles
      .getByRole('button', { name: /Alice/ })
      .getAttribute('aria-pressed'),
  ).toBe('true')
  expect(profiles.getByRole('button', { name: /Bob/ })).toBeTruthy()
  expect(
    screen.queryByRole('group', { name: 'studioSettings.defaultEntry' }),
  ).toBeNull()
  expect(
    screen
      .getByRole('button', { name: 'studioSettings.open' })
      .getAttribute('title'),
  ).toBe('alice')
  expect(screen.queryByText('API Key')).toBeNull()
  expect(screen.queryByRole('switch')).toBeNull()
  expect(document.body.textContent).not.toContain('user-key')
  expect(document.body.textContent).not.toContain('root-key')
  expect(state.activateProfile).not.toHaveBeenCalled()
})
it('hides open-source workbench shortcuts for a hosted API key connection', () => {
  state.connection.baseUrl = 'https://api.vikingdb.cn-beijing.volces.com'
  openMenu()
  expect(screen.queryByRole('link', { name: 'home:myUsage' })).toBeNull()
  expect(
    screen.queryByRole('link', { name: 'navigation.monitoring.title' }),
  ).toBeNull()
  expect(screen.queryByRole('link', { name: 'oauth:verify.title' })).toBeNull()
})
it('links ordinary workbench users to cross-device verification without component monitoring', () => {
  state.role = 'user'
  openMenu()
  expect(
    screen
      .getByRole('link', { name: 'oauth:verify.title' })
      .getAttribute('href'),
  ).toBe('/oauth/verify')
  expect(
    screen.queryByRole('link', { name: 'navigation.monitoring.title' }),
  ).toBeNull()
})
it('omits workbench shortcuts from the management menu', () => {
  openMenu(true)
  expect(screen.queryByRole('link', { name: 'home:myUsage' })).toBeNull()
  expect(screen.queryByRole('link', { name: 'oauth:verify.title' })).toBeNull()
  expect(
    screen.queryByRole('link', { name: 'navigation.monitoring.title' }),
  ).toBeNull()
})
it('activates a saved connection and closes the preferences menu', async () => {
  openMenu()
  fireEvent.click(screen.getByRole('button', { name: /Bob/ }))
  expect(state.activateProfile).toHaveBeenCalledWith('other')
  await waitFor(() =>
    expect(
      screen
        .getByRole('button', { name: 'studioSettings.open' })
        .getAttribute('aria-expanded'),
    ).toBe('false'),
  )
})
it.each([
  [false, '/connections/new', '/settings'],
  [true, '/admin/connections/new', '/admin/settings'],
] as const)(
  'keeps connection routes within the current management=%s surface',
  (managementMode, addPath, managePath) => {
    openMenu(managementMode)
    expect(
      screen
        .getByRole('link', { name: 'studioSettings.addConnection' })
        .getAttribute('href'),
    ).toBe(addPath)
    expect(
      screen
        .getByRole('link', { name: 'studioSettings.manageConnections' })
        .getAttribute('href'),
    ).toBe(managePath)
  },
)
it.each([
  ['root', true, 'studioSettings.root'],
  ['admin', true, 'studioSettings.accountAdmin'],
  ['root', false, 'alice'],
  ['user', false, 'alice'],
] as const)(
  'shows the active namespace for %s with management=%s',
  (role, managementMode, label) => {
    state.role = role
    render(<StudioSettingsMenu managementMode={managementMode} />)
    const trigger = screen.getByRole('button', { name: 'studioSettings.open' })
    expect(trigger.getAttribute('title')).toBe(label)
    expect(Boolean(screen.queryByText('AL'))).toBe(!managementMode)
  },
)
it('updates the user avatar and name when the workbench identity changes', () => {
  const view = render(<StudioSettingsMenu managementMode={false} />)
  expect(screen.getByText('AL')).toBeTruthy()
  state.connection.userId = 'bob'
  view.rerender(<StudioSettingsMenu managementMode={false} />)
  expect(screen.getByText('BO')).toBeTruthy()
  expect(
    screen
      .getByRole('button', { name: 'studioSettings.open' })
      .getAttribute('title'),
  ).toBe('bob')
  expect(screen.queryByText('alice')).toBeNull()
})
it('shows Root rather than a stale User ID when a Root connection has no data identity', () => {
  state.connection.apiKey = ''
  render(<StudioSettingsMenu managementMode={false} />)
  expect(
    screen
      .getByRole('button', { name: 'studioSettings.open' })
      .getAttribute('title'),
  ).toBe('studioSettings.root')
  expect(screen.queryByText('alice')).toBeNull()
})
it('keeps language and appearance controls together', () => {
  openMenu()
  fireEvent.click(screen.getByRole('button', { name: '中文' }))
  expect(state.changeLanguage).toHaveBeenCalledWith('zh-CN')
  expect(localStorage.getItem('i18nextLng')).toBe('zh-CN')
  fireEvent.click(screen.getByRole('button', { name: 'studioSettings.dark' }))
  expect(state.setTheme).toHaveBeenCalledWith('dark')
})
it('offers personal usage and connection management to a user connection', () => {
  state.role = 'user'
  openMenu()
  expect(
    screen.getByRole('link', { name: 'home:myUsage' }).getAttribute('href'),
  ).toBe('/usage')
  expect(
    screen.queryByRole('link', { name: 'navigation.monitoring.title' }),
  ).toBeNull()
  expect(
    screen
      .getByRole('link', { name: 'studioSettings.manageConnections' })
      .getAttribute('href'),
  ).toBe('/settings')
})

it.each(['dev', 'trusted', 'oidc', 'ldap'] as const)(
  'hides cross-device verification and API key sign-in badge in %s mode',
  (mode) => {
    state.serverMode = mode
    state.connection.authMode = mode
    state.connection.apiKey = mode === 'dev' || mode === 'trusted' ? '' : 'tok'
    state.otherConnection = {
      ...state.connection,
      userId: 'bob',
      authMode: 'trusted',
      apiKey: '',
      adminApiKey: 'trusted-root',
    }
    render(<StudioSettingsMenu managementMode={false} />)
    fireEvent.click(screen.getByRole('button', { name: 'studioSettings.open' }))
    expect(
      screen.queryByRole('link', { name: 'oauth:verify.title' }),
    ).toBeNull()
    expect(screen.queryByText('studioSettings.apiKeySignIn')).toBeNull()
    expect(screen.getByRole('link', { name: 'home:myUsage' })).toBeTruthy()
    fireEvent.click(
      screen.getByRole('button', { name: 'studioSettings.switchAccount' }),
    )
    const profiles = within(
      screen.getByRole('group', { name: 'studioSettings.connections' }),
    )
    const bobButton = profiles.getByRole('button', { name: /Bob/ })
    expect(bobButton.querySelector('.bg-\\[\\#7672ff\\]')).toBeNull()
    expect(bobButton.querySelector('.bg-\\[\\#129d86\\]')).toBeTruthy()
  },
)

it('shows LDAP and OIDC sign-in labels and JWT expiry status in the avatar menu', () => {
  state.serverMode = 'ldap'
  state.connection.authMode = 'ldap'
  state.connection.apiKey = btoa('alice:secret')
  render(<StudioSettingsMenu managementMode={false} />)
  fireEvent.click(screen.getByRole('button', { name: 'studioSettings.open' }))
  expect(screen.getByText('studioSettings.ldapSignIn')).toBeTruthy()
  cleanup()

  const futurePayload = btoa(
    JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 1800 }),
  )
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '')
  state.serverMode = 'oidc'
  state.connection.authMode = 'oidc'
  state.connection.apiKey = `eyJhbGciOiJSUzI1NiJ9.${futurePayload}.sig`
  render(<StudioSettingsMenu managementMode={false} />)
  fireEvent.click(screen.getByRole('button', { name: 'studioSettings.open' }))
  expect(screen.getByText('studioSettings.oidcSignIn')).toBeTruthy()
  expect(screen.getByText('studioSettings.oidcExpiresIn')).toBeTruthy()
})
