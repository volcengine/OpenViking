// @vitest-environment jsdom
import brandLockup from '#/assets/onboarding/brand.svg'
import { StudioSetup } from '#/features/connection/components/studio-setup'
import { StudioSetupRequestError } from '#/features/connection/lib/onboarding'
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  verify: vi.fn(),
  complete: vi.fn(),
  health: vi.fn(),
  language: vi.fn(),
  theme: vi.fn(),
}))
vi.mock('#/features/connection/components/setup-identity-directory', () => ({
  SetupIdentityDirectory: ({
    onSelect,
  }: {
    onSelect: (identity: { accountId: string; userId: string }) => void
  }) => (
    <button
      type="button"
      onClick={() => onSelect({ accountId: 'team', userId: 'alice' })}
    >
      choose-directory-user
    </button>
  ),
}))
vi.mock('next-themes', () => ({
  useTheme: () => ({ theme: 'system', setTheme: mocks.theme }),
}))
vi.mock('react-i18next', async (original) => ({
  ...(await original<Record<string, unknown>>()),
  useTranslation: () => ({
    t: (key: string, options?: { address?: string }) =>
      key === 'hostedAddress' ? options?.address : key,
    i18n: {
      language: 'en',
      resolvedLanguage: 'en',
      changeLanguage: mocks.language,
    },
  }),
}))
vi.mock('#/features/connection/lib/health', async (original) => ({
  ...(await original<Record<string, unknown>>()),
  fetchConnectionHealth: mocks.health,
}))
vi.mock('#/features/connection/lib/onboarding', async (original) => ({
  ...(await original<Record<string, unknown>>()),
  markStudioSetupPending: vi.fn(),
  verifyStudioSetup: mocks.verify,
  completeStudioSetup: mocks.complete,
}))
afterEach(() => {
  cleanup()
  vi.unstubAllEnvs()
})
beforeEach(() => {
  vi.clearAllMocks()
  mocks.health.mockRejectedValue(new Error('offline'))
  localStorage.clear()
})

it('groups workspace choices by endpoint despite different identities and credentials, keeping the active profile', async () => {
  const connection = {
    serviceSelection: 'opensource',
    baseUrl: 'http://127.0.0.1:1933',
    apiKey: '',
    adminApiKey: '',
    accountId: 'default',
    userId: 'default',
  }
  localStorage.setItem(
    'ov_console_connection_profiles',
    JSON.stringify({
      activeId: 'second',
      profiles: [
        {
          id: 'first',
          name: 'Default',
          connection: {
            ...connection,
            baseUrl: connection.baseUrl + '/',
            userId: 'alice',
            apiKey: 'alice-key',
          },
        },
        {
          id: 'second',
          name: 'Open source',
          connection: { ...connection, userId: '' },
        },
        {
          id: 'third',
          name: 'Remote',
          connection: { ...connection, baseUrl: 'https://remote.test/ov' },
        },
      ],
    }),
  )
  render(<StudioSetup onComplete={vi.fn()} canReturnToWorkspace />)
  const selector = screen.getByRole('combobox', {
    name: 'connectionChoice',
  })
  expect(selector.textContent).toContain('openSourceConnection · ')
  const user = userEvent.setup()
  fireEvent.click(screen.getByRole('button', { name: 'advanced' }))
  expect(
    screen.getByLabelText<HTMLInputElement>('settings:fields.user').value,
  ).toBe('')
  await user.click(screen.getByRole('combobox', { name: 'connectionChoice' }))
  expect(await screen.findAllByRole('option')).toHaveLength(3)
  expect(
    screen.getAllByRole('option', {
      name: 'openSourceConnection · 127.0.0.1:1933',
    }),
  ).toHaveLength(1)
  expect(screen.queryByRole('option', { name: 'Default' })).toBeNull()
  await user.click(
    screen.getByRole('option', { name: 'openSourceConnection · remote.test' }),
  )
  expect(
    screen.getByRole('combobox', { name: 'connectionChoice' }).textContent,
  ).toContain('openSourceConnection · remote.test')
  expect(screen.getAllByText('https://remote.test/ov').length).toBeGreaterThan(
    0,
  )
  await user.click(screen.getByRole('combobox', { name: 'connectionChoice' }))
  await user.click(await screen.findByRole('option', { name: 'newConnection' }))
  expect(
    screen.getByRole<HTMLButtonElement>('button', { name: 'connectAndEnter' })
      .disabled,
  ).toBe(false)
  expect(
    screen.getByLabelText<HTMLInputElement>('settings:fields.baseUrl').value,
  ).toBe('')
})
it('shows the hosted server address on the connection form and requires a fresh API key each time', () => {
  localStorage.setItem(
    'ov_console_connection_profiles',
    JSON.stringify({
      activeId: 'hosted',
      profiles: [
        {
          id: 'hosted',
          name: 'Hosted',
          connection: {
            serviceSelection: 'volcengine',
            baseUrl: 'https://saved.hosted.test/ov',
            apiKey: 'saved-user-key',
            adminApiKey: 'saved-admin-key',
            accountId: 'default',
            userId: 'default',
          },
        },
      ],
    }),
  )
  const first = render(<StudioSetup onComplete={vi.fn()} />)
  const endpoint = screen.getByLabelText<HTMLInputElement>('hostedEndpoint')
  expect(endpoint.textContent).toBe('https://saved.hosted.test/ov')
  expect(
    screen.queryByRole('combobox', { name: 'connectionChoice' }),
  ).toBeNull()
  expect(screen.queryByRole('textbox', { name: 'hostedEndpoint' })).toBeNull()
  expect(
    screen.queryByRole('combobox', { name: 'connectionChoice' }),
  ).toBeNull()
  expect(screen.getByLabelText('hostedEndpoint')).toBeTruthy()
  const key = screen.getByLabelText<HTMLInputElement>('keyLabel')
  expect(key.value).toBe('')
  expect(key.autocomplete).toBe('off')
  fireEvent.change(key, { target: { value: 'entered-key' } })
  first.unmount()

  render(<StudioSetup onComplete={vi.fn()} />)
  expect(screen.getByLabelText<HTMLInputElement>('keyLabel').value).toBe('')
})
it('reuses an existing hosted profile only after the user reenters its API key', async () => {
  localStorage.setItem(
    'ov_console_connection_profiles',
    JSON.stringify({
      activeId: 'hosted',
      profiles: [
        {
          id: 'hosted',
          name: 'Hosted',
          connection: {
            serviceSelection: 'volcengine',
            baseUrl: 'https://saved.hosted.test/ov',
            apiKey: 'saved-user-key',
            adminApiKey: '',
            accountId: 'team',
            userId: 'alice',
          },
        },
      ],
    }),
  )
  mocks.verify.mockImplementation(async (draft) => draft)
  render(<StudioSetup onComplete={vi.fn()} />)
  expect(screen.getByLabelText('hostedEndpoint').textContent).toBe(
    'https://saved.hosted.test/ov',
  )
  const key = screen.getByLabelText<HTMLInputElement>('keyLabel')
  expect(key.value).toBe('')
  fireEvent.change(key, { target: { value: 'saved-user-key' } })
  fireEvent.click(screen.getByRole('button', { name: 'connectAndEnter' }))
  await waitFor(() => expect(mocks.complete).toHaveBeenCalled())
  expect(mocks.complete).toHaveBeenCalledWith(
    expect.objectContaining({ apiKey: 'saved-user-key' }),
    'studio:providers.volcengine',
    'hosted',
  )
})
it('accepts an older hosted profile without an API key after manual verification', async () => {
  localStorage.setItem(
    'ov_console_connection_profiles',
    JSON.stringify({
      activeId: 'legacy-hosted',
      profiles: [
        {
          id: 'legacy-hosted',
          name: 'Hosted',
          connection: {
            serviceSelection: 'volcengine',
            baseUrl: 'https://saved.hosted.test/ov',
            adminApiKey: '',
            accountId: 'default',
            userId: 'default',
          },
        },
      ],
    }),
  )
  const done = vi.fn()
  mocks.verify.mockImplementation(async (draft) => draft)
  render(<StudioSetup onComplete={done} />)
  expect(screen.getByLabelText('hostedEndpoint').textContent).toBe(
    'https://saved.hosted.test/ov',
  )
  fireEvent.change(screen.getByLabelText('keyLabel'), {
    target: { value: 'newly-entered-key' },
  })
  fireEvent.click(screen.getByRole('button', { name: 'connectAndEnter' }))
  await waitFor(() => expect(mocks.complete).toHaveBeenCalled())
  expect(mocks.complete).toHaveBeenCalledWith(
    expect.objectContaining({ apiKey: 'newly-entered-key' }),
    'studio:providers.volcengine',
    undefined,
  )
  await waitFor(() => expect(done).toHaveBeenCalledOnce())
  expect(screen.queryByRole('alert')).toBeNull()
})
it('selects the configured open-source address when switching from hosted', () => {
  const hosted = {
    serviceSelection: 'volcengine',
    baseUrl: 'https://api.vikingdb.cn-beijing.volces.com/openviking',
    apiKey: 'hosted-key',
    adminApiKey: '',
    accountId: 'default',
    userId: 'default',
  }
  localStorage.setItem(
    'ov_console_connection_profiles',
    JSON.stringify({
      activeId: 'hosted',
      profiles: [
        { id: 'hosted', name: 'Hosted', connection: hosted },
        {
          id: 'opensource',
          name: 'Open source',
          connection: {
            ...hosted,
            serviceSelection: 'opensource',
            baseUrl: 'https://configured.example/ov',
          },
        },
      ],
    }),
  )
  render(<StudioSetup onComplete={vi.fn()} />)
  fireEvent.click(screen.getByLabelText('privateDeployment'))
  expect(
    screen.getByRole('combobox', { name: 'connectionChoice' }).textContent,
  ).toContain('openSourceConnection · ')
  expect(
    screen.getAllByTitle('https://configured.example/ov').length,
  ).toBeGreaterThan(0)
  expect(screen.queryByLabelText('settings:fields.baseUrl')).toBeNull()
})

it('offers the local development service when only a hosted link is saved', () => {
  localStorage.setItem(
    'ov_console_connection_profiles',
    JSON.stringify({
      activeId: 'hosted',
      profiles: [
        {
          id: 'hosted',
          name: 'Hosted',
          connection: {
            serviceSelection: 'volcengine',
            baseUrl: 'https://api.vikingdb.cn-beijing.volces.com/openviking',
            apiKey: 'hosted-key',
            adminApiKey: '',
            accountId: 'default',
            userId: 'default',
          },
        },
      ],
    }),
  )
  render(<StudioSetup onComplete={vi.fn()} />)
  fireEvent.click(screen.getByLabelText('privateDeployment'))
  expect(
    screen.getByRole('combobox', { name: 'connectionChoice' }).textContent,
  ).toContain('openSourceConnection · 127.0.0.1:1933')
  expect(screen.getAllByTitle('http://127.0.0.1:1933').length).toBeGreaterThan(
    0,
  )
  expect(screen.queryByLabelText('settings:fields.baseUrl')).toBeNull()
})
it('requires a valid new open-source address before continuing', () => {
  render(<StudioSetup onComplete={vi.fn()} />)
  const next = screen.getByRole<HTMLButtonElement>('button', {
    name: 'connectAndEnter',
  })
  expect(next.disabled).toBe(false)
  fireEvent.click(next)
  expect(mocks.verify).not.toHaveBeenCalled()
  fireEvent.change(screen.getByLabelText('settings:fields.baseUrl'), {
    target: { value: 'ftp://invalid.test' },
  })
  expect(next.disabled).toBe(false)
  fireEvent.click(next)
  expect(mocks.verify).not.toHaveBeenCalled()
  fireEvent.change(screen.getByLabelText('settings:fields.baseUrl'), {
    target: { value: 'http://service.test' },
  })
  expect(next.disabled).toBe(false)
  expect(
    screen.getByLabelText<HTMLInputElement>('settings:fields.baseUrl').value,
  ).toBe('http://service.test')
})
it('switches language immediately without clearing connection fields', () => {
  render(<StudioSetup onComplete={vi.fn()} />)
  fireEvent.click(screen.getByRole('button', { name: '简体中文' }))
  expect(mocks.language).toHaveBeenCalledWith('zh-CN')
  expect(localStorage.getItem('i18nextLng')).toBe('zh-CN')
  fireEvent.change(screen.getByLabelText('settings:fields.baseUrl'), {
    target: { value: 'http://service.test' },
  })
  fireEvent.change(screen.getByLabelText('keyLabel'), {
    target: { value: 'synthetic-key' },
  })
  expect(
    screen.getByLabelText<HTMLInputElement>('settings:fields.baseUrl').value,
  ).toBe('http://service.test')
  expect(screen.getByLabelText<HTMLInputElement>('keyLabel').value).toBe(
    'synthetic-key',
  )
})
it('keeps advanced fields out of keyboard navigation while collapsed and preserves their values', () => {
  render(<StudioSetup onComplete={vi.fn()} canReturnToWorkspace />)
  fireEvent.change(screen.getByLabelText('settings:fields.baseUrl'), {
    target: { value: 'http://service.test' },
  })
  const toggle = screen.getByRole('button', { name: 'advanced' })
  const fields = document.getElementById('setup-advanced-fields')
  expect(toggle.getAttribute('aria-expanded')).toBe('false')
  expect(fields?.hasAttribute('inert')).toBe(true)
  fireEvent.click(toggle)
  expect(toggle.getAttribute('aria-expanded')).toBe('true')
  expect(fields?.hasAttribute('inert')).toBe(false)
  fireEvent.change(screen.getByLabelText('settings:fields.account'), {
    target: { value: 'team' },
  })
  fireEvent.click(toggle)
  expect(fields?.hasAttribute('inert')).toBe(true)
  fireEvent.click(toggle)
  expect(
    screen.getByLabelText<HTMLInputElement>('settings:fields.account').value,
  ).toBe('team')
})
it('keeps manual account and user fields without a user-directory action', () => {
  render(<StudioSetup onComplete={vi.fn()} canReturnToWorkspace />)
  fireEvent.change(screen.getByLabelText('settings:fields.baseUrl'), {
    target: { value: 'http://service.test' },
  })
  fireEvent.click(screen.getByRole('button', { name: 'advanced' }))
  fireEvent.change(screen.getByLabelText('settings:fields.account'), {
    target: { value: 'work-memory' },
  })
  fireEvent.change(screen.getByLabelText('settings:fields.user'), {
    target: { value: 'wangladi' },
  })
  expect(screen.queryByRole('button', { name: 'loadUsers' })).toBeNull()
  expect(screen.queryByRole('combobox', { name: 'chooseUser' })).toBeNull()
  expect(
    screen.getByLabelText<HTMLInputElement>('settings:fields.user').value,
  ).toBe('wangladi')
})
it('verifies and enters with one submit and retries persistence without repeating verification', async () => {
  const done = vi.fn()
  mocks.verify.mockImplementation(async (draft) => draft)
  mocks.complete
    .mockRejectedValueOnce(new Error('storage unavailable'))
    .mockResolvedValueOnce(undefined)
  render(<StudioSetup onComplete={done} />)
  fireEvent.change(screen.getByLabelText('settings:fields.baseUrl'), {
    target: { value: 'http://service.test' },
  })
  fireEvent.click(screen.getByRole('button', { name: 'connectAndEnter' }))
  await waitFor(() =>
    expect(screen.getByRole('alert').textContent).toContain('storageError'),
  )
  expect(done).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole('button', { name: 'enter' }))
  await waitFor(() => expect(done).toHaveBeenCalledOnce())
  expect(mocks.verify).toHaveBeenCalledOnce()
  expect(mocks.complete).toHaveBeenCalledTimes(2)
})
it('keeps the user in setup on verification failure', async () => {
  mocks.verify.mockRejectedValueOnce(new Error('Forbidden'))
  const done = vi.fn()
  render(<StudioSetup onComplete={done} />)
  fireEvent.change(screen.getByLabelText('settings:fields.baseUrl'), {
    target: { value: 'http://service.test' },
  })
  fireEvent.click(screen.getByRole('button', { name: 'connectAndEnter' }))
  await waitFor(() =>
    expect(screen.getByRole('alert').textContent).toContain('Forbidden'),
  )
  expect(done).not.toHaveBeenCalled()
})
it('displays the hosted endpoint without offering an editable address', async () => {
  render(<StudioSetup onComplete={vi.fn()} />)
  fireEvent.click(screen.getByLabelText('hostedService.volcengine'))
  const endpoint = 'https://api.vikingdb.cn-beijing.volces.com/openviking'
  expect(screen.getByText(endpoint)).toBeTruthy()
  expect(screen.queryByRole('textbox', { name: 'hostedEndpoint' })).toBeNull()
  expect(screen.getAllByRole('radio')).toHaveLength(3)
  expect(screen.getByLabelText('hostedService.volcengine')).toBeTruthy()
  expect(screen.getByText(endpoint)).toBeTruthy()
  fireEvent.change(screen.getByLabelText('keyLabel'), {
    target: { value: 'hosted-key' },
  })
  fireEvent.click(screen.getByRole('button', { name: 'connectAndEnter' }))
  await waitFor(() =>
    expect(mocks.verify).toHaveBeenCalledWith(
      expect.objectContaining({ baseUrl: endpoint, apiKey: 'hosted-key' }),
      expect.any(AbortSignal),
    ),
  )
})

it('keeps each workspace draft isolated when switching providers', () => {
  render(<StudioSetup onComplete={vi.fn()} />)
  const url = () =>
    screen.getByLabelText<HTMLInputElement>('settings:fields.baseUrl')
  const key = () => screen.getByLabelText<HTMLInputElement>('keyLabel')
  fireEvent.change(url(), { target: { value: 'http://oss.test' } })
  fireEvent.change(key(), { target: { value: 'synthetic-oss' } })
  fireEvent.click(screen.getByLabelText('hostedService.volcengine'))
  expect(screen.getByLabelText('hostedEndpoint').textContent).toBe(
    'https://api.vikingdb.cn-beijing.volces.com/openviking',
  )
  expect(screen.getByLabelText('hostedEndpoint')).toBeTruthy()
  expect(key().value).toBe('')
  fireEvent.change(key(), { target: { value: 'synthetic-cloud' } })
  fireEvent.click(screen.getByLabelText('privateDeployment'))
  expect(url().value).toBe('http://oss.test')
  expect(key().value).toBe('synthetic-oss')
  fireEvent.click(screen.getByLabelText('hostedService.volcengine'))
  expect(screen.getByLabelText('hostedEndpoint').textContent).toBe(
    'https://api.vikingdb.cn-beijing.volces.com/openviking',
  )
  expect(key().value).toBe('synthetic-cloud')
  fireEvent.click(screen.getByLabelText('hostedService.byteplus'))
  expect(screen.getByLabelText('hostedEndpoint').textContent).toBe(
    'https://api.vikingdb.ap-southeast-1.bytepluses.com/openviking',
  )
  expect(key().value).toBe('')
  fireEvent.click(screen.getByLabelText('hostedService.volcengine'))
  expect(screen.getByLabelText('hostedEndpoint').textContent).toBe(
    'https://api.vikingdb.cn-beijing.volces.com/openviking',
  )
  expect(key().value).toBe('synthetic-cloud')
})

it('opens a BytePlus connection saved as open source as BytePlus', () => {
  const baseUrl =
    'https://api.vikingdb.ap-southeast-1.bytepluses.com/openviking'
  localStorage.setItem(
    'ov_console_connection_profiles',
    JSON.stringify({
      activeId: 'saved',
      profiles: [
        {
          id: 'saved',
          name: 'Saved',
          connection: {
            serviceSelection: 'opensource',
            baseUrl,
            apiKey: 'saved-key',
            adminApiKey: '',
            accountId: 'default',
            userId: 'default',
          },
        },
      ],
    }),
  )
  render(<StudioSetup onComplete={vi.fn()} />)
  expect(
    screen.getByLabelText<HTMLInputElement>('hostedService.byteplus').checked,
  ).toBe(true)
  expect(screen.getByLabelText('hostedEndpoint').textContent).toBe(baseUrl)
})

it('uses the bundled brand asset for embedded deployments', () => {
  vi.stubEnv('BASE_URL', '/studio/')
  const { container } = render(<StudioSetup onComplete={vi.fn()} />)
  expect(container.querySelector('img')?.getAttribute('src')).toBe(brandLockup)
})

it('cancels an in-flight verification without replacing the saved workspace', async () => {
  const onCancel = vi.fn()
  const onComplete = vi.fn()
  localStorage.setItem('ov_studio_setup', 'complete')
  mocks.verify.mockImplementationOnce(() => new Promise(() => {}))
  render(
    <StudioSetup
      onComplete={onComplete}
      onCancel={onCancel}
      canReturnToWorkspace
    />,
  )
  fireEvent.change(screen.getByLabelText('settings:fields.baseUrl'), {
    target: { value: 'https://other.test' },
  })
  fireEvent.click(screen.getByRole('button', { name: 'connectAndEnter' }))
  await waitFor(() => expect(mocks.verify).toHaveBeenCalled())
  const signal = mocks.verify.mock.calls[0][1] as AbortSignal
  fireEvent.click(screen.getByRole('button', { name: 'cancel' }))
  expect(signal.aborted).toBe(true)
  expect(onCancel).toHaveBeenCalledOnce()
  expect(onComplete).not.toHaveBeenCalled()
  expect(mocks.complete).not.toHaveBeenCalled()
  expect(localStorage.getItem('ov_studio_setup')).toBe('complete')
})

it('keeps the first-use screen focused while keeping advanced fields collapsed by default', () => {
  render(<StudioSetup onComplete={vi.fn()} onCancel={vi.fn()} />)
  expect(screen.queryByRole('button', { name: 'exit' })).toBeNull()
  expect(screen.queryByRole('button', { name: 'cancel' })).toBeNull()
  const toggle = screen.getByRole('button', { name: 'advanced' })
  expect(toggle.getAttribute('aria-expanded')).toBe('false')
  expect(
    document.getElementById('setup-advanced-fields')?.hasAttribute('inert'),
  ).toBe(true)
  expect(screen.getByLabelText('settings:fields.baseUrl')).toBe(
    document.activeElement,
  )
})

it('opens the identity directory automatically when a trusted root key fails default data verification on first launch', async () => {
  const verifiedTrustedConnection = {
    serviceSelection: 'opensource' as const,
    authMode: 'trusted' as const,
    baseUrl: 'https://trusted.test',
    apiKey: '',
    adminApiKey: 'trusted-root',
    accountId: 'default',
    userId: 'default',
  }
  mocks.verify.mockRejectedValueOnce(
    new StudioSetupRequestError(
      'data',
      new Error('Account default not found'),
      verifiedTrustedConnection,
      verifiedTrustedConnection,
    ),
  )
  render(<StudioSetup onComplete={vi.fn()} />)
  fireEvent.change(screen.getByLabelText('settings:fields.baseUrl'), {
    target: { value: 'https://trusted.test' },
  })
  fireEvent.change(screen.getByLabelText('keyLabel'), {
    target: { value: 'trusted-root' },
  })
  fireEvent.click(screen.getByRole('button', { name: 'connectAndEnter' }))

  const pickUser = await screen.findByText('choose-directory-user')
  expect(screen.queryByRole('alert')).toBeNull()
  expect(screen.getByText('trustedControlVerified')).toBeTruthy()
  expect(screen.queryByLabelText('keyLabel')).toBeNull()

  fireEvent.click(pickUser)
  mocks.verify.mockImplementationOnce(async (draft) => draft)
  fireEvent.click(screen.getByRole('button', { name: 'connectAndEnter' }))
  await waitFor(() =>
    expect(mocks.verify).toHaveBeenLastCalledWith(
      expect.objectContaining({
        adminApiKey: 'trusted-root',
        apiKey: '',
        accountId: 'team',
        userId: 'alice',
      }),
      expect.any(AbortSignal),
    ),
  )
  expect(screen.getByRole('button', { name: 'enter' })).toBeTruthy()
})

it('opens the account/user picker only after Verify and rejects a mismatched user key', async () => {
  mocks.verify.mockImplementationOnce(async (draft) => draft)
  render(<StudioSetup onComplete={vi.fn()} canReturnToWorkspace />)
  fireEvent.change(screen.getByLabelText('settings:fields.baseUrl'), {
    target: { value: 'https://service.test' },
  })
  fireEvent.click(screen.getByRole('button', { name: 'advanced' }))
  fireEvent.change(screen.getByLabelText('settings:fields.rootApiKey'), {
    target: { value: 'root-secret' },
  })
  expect(screen.queryByText('choose-directory-user')).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'connectAndEnter' }))
  fireEvent.click(
    await screen.findByRole('button', { name: 'directoryOptions' }),
  )
  fireEvent.click(await screen.findByText('choose-directory-user'))
  expect(screen.getByLabelText<HTMLInputElement>('keyLabel').value).toBe('')
  expect(screen.queryByRole('button', { name: 'enter' })).toBeNull()
  mocks.verify.mockImplementationOnce(async (draft) => ({
    ...draft,
    accountId: 'other',
    userId: 'bob',
  }))
  fireEvent.change(screen.getByLabelText('keyLabel'), {
    target: { value: 'wrong-user-key' },
  })
  fireEvent.click(screen.getByRole('button', { name: 'connectAndEnter' }))
  await waitFor(() =>
    expect(screen.getByRole('alert').textContent).toContain(
      'directoryIdentityMismatch',
    ),
  )
  expect(screen.queryByRole('button', { name: 'enter' })).toBeNull()
})

// Persistence is tested separately with real Web Crypto in credential-storage.test.ts.
vi.mock('#/features/connection/lib/credential-storage', () => ({
  readCredentialStorage: (key: string) => localStorage.getItem(key),
  writeCredentialStorage: (key: string, value: string) =>
    localStorage.setItem(key, value),
  flushCredentialStorage: async () => {},
}))

it('prefills the serving OpenViking origin for an embedded first launch', () => {
  window.history.replaceState(null, '', '/studio/onboarding')
  try {
    render(<StudioSetup onComplete={vi.fn()} />)
    expect(
      screen.getByLabelText<HTMLInputElement>('settings:fields.baseUrl').value,
    ).toBe(window.location.origin)
    expect(
      screen
        .getByRole('button', { name: 'connectAndEnter' })
        .hasAttribute('disabled'),
    ).toBe(false)
  } finally {
    window.history.replaceState(null, '', '/')
  }
})

it('keeps API keys masked until explicitly revealed', () => {
  render(<StudioSetup onComplete={vi.fn()} />)
  const key = screen.getByLabelText<HTMLInputElement>('keyLabel')
  fireEvent.change(key, { target: { value: 'synthetic-secret' } })
  expect(key.type).toBe('password')
  fireEvent.click(screen.getByRole('button', { name: 'showKey' }))
  expect(key.type).toBe('text')
  expect(key.value).toBe('synthetic-secret')
  fireEvent.click(screen.getByRole('button', { name: 'hideKey' }))
  expect(key.type).toBe('password')
})

it.each([
  ['ldap', 'unsupportedLdapMode'],
  ['oidc', 'unsupportedOidcMode'],
] as const)(
  'blocks connection with an unsupported notice when /health detects %s',
  async (authMode, expectedKey) => {
    mocks.health.mockResolvedValueOnce({ version: 'test', auth_mode: authMode })
    render(<StudioSetup onComplete={vi.fn()} />)
    fireEvent.change(screen.getByLabelText('settings:fields.baseUrl'), {
      target: { value: `http://${authMode}.test:1933` },
    })
    expect(await screen.findByText(expectedKey)).toBeTruthy()
    expect(screen.queryByLabelText('keyLabel')).toBeNull()
    expect(screen.queryByRole('button', { name: 'advanced' })).toBeNull()
    expect(
      screen.getByRole<HTMLButtonElement>('button', { name: 'connectAndEnter' })
        .disabled,
    ).toBe(true)
  },
)

it('prefers live detectedMode over stale saved draft.authMode when a server switches modes', async () => {
  localStorage.setItem(
    'ov_console_connection_profiles',
    JSON.stringify({
      activeId: 'saved-oss',
      profiles: [
        {
          id: 'saved-oss',
          name: 'Open source',
          connection: {
            serviceSelection: 'opensource',
            authMode: 'api_key',
            baseUrl: 'http://switched.test:1933',
            apiKey: 'old-key',
            adminApiKey: '',
            accountId: 'default',
            userId: 'default',
          },
        },
      ],
    }),
  )
  mocks.health.mockResolvedValueOnce({ version: 'test', auth_mode: 'dev' })
  render(<StudioSetup onComplete={vi.fn()} canReturnToWorkspace />)
  expect(await screen.findByText('devNoKeyHint')).toBeTruthy()
  expect(screen.queryByLabelText('keyLabel')).toBeNull()
})

it('moves focus to the API key when selecting the hosted service', () => {
  render(<StudioSetup onComplete={vi.fn()} />)
  fireEvent.click(screen.getByLabelText('hostedService.volcengine'))
  expect(screen.getByLabelText('keyLabel')).toBe(document.activeElement)
  expect(screen.queryByLabelText('settings:fields.baseUrl')).toBeNull()
  expect(
    screen.getByLabelText('hostedEndpoint').closest('fieldset')?.className,
  ).toBe('setup-provider')
})
