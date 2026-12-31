// @vitest-environment jsdom
import { GeneratedCredentialDialog } from '#/features/connection/components/generated-credential-dialog'
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  change: vi.fn(),
  clear: vi.fn(),
  copy: vi.fn(),
  navigate: vi.fn(),
  flush: vi.fn(),
  connection: { accountId: '', userId: '', apiKey: '' },
  credential: { accountId: '', userId: '', apiKey: '' },
}))
vi.mock('#/features/connection/hooks/use-app-connection', () => ({
  useAppConnection: () => ({
    clearGeneratedCredential: mocks.clear,
    connection: mocks.connection,
    generatedCredential: mocks.credential,
    switchIdentity: mocks.change,
  }),
}))
vi.mock('#/features/connection/lib/credential-storage', () => ({
  flushCredentialStorage: mocks.flush,
}))
vi.mock('#/shared/lib/clipboard', () => ({ copyTextToClipboard: mocks.copy }))
vi.mock('@tanstack/react-router', () => ({ useNavigate: () => mocks.navigate }))
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}))

const manager = { accountId: 'team', userId: 'manager', apiKey: 'manager-key' }
const alice = { accountId: 'team', userId: 'alice', apiKey: 'alice-key' }
const rotated = { ...manager, apiKey: 'rotated-key' }
const button = (name: string) => screen.queryByRole('button', { name })
const click = (name: string) =>
  fireEvent.click(screen.getByRole('button', { name }))

beforeEach(() => {
  mocks.connection = manager
  mocks.credential = alice
})
afterEach(() => {
  cleanup()
  vi.resetAllMocks()
})

it('hands over another user key without signing in or saving it', async () => {
  render(<GeneratedCredentialDialog />)
  click('actions.copy')
  await waitFor(() => expect(mocks.copy).toHaveBeenCalledWith('alice-key'))
  click('keyResult.dismiss')
  expect(mocks.clear).toHaveBeenCalled()
  expect(mocks.change).not.toHaveBeenCalled()
  expect(mocks.flush).not.toHaveBeenCalled()
})

it.each([
  ['another user', manager, alice, 'signInAs'],
  [
    'the same user name in another Account',
    manager,
    { ...rotated, accountId: 'other' },
    'signInAs',
  ],
  [
    'the selected user while Root has no data key',
    { ...alice, apiKey: '' },
    alice,
    'signInAs',
  ],
  ['a rotated key of the current user', manager, rotated, 'useNewKey'],
  ['the key already in use', manager, manager, null],
])(
  'offers only the matching identity action for %s',
  (_, connection, credential, action) => {
    mocks.connection = connection
    mocks.credential = credential
    render(<GeneratedCredentialDialog />)
    expect(Boolean(button('keyResult.signInAs'))).toBe(action === 'signInAs')
    expect(Boolean(button('keyResult.useNewKey'))).toBe(action === 'useNewKey')
    expect(Boolean(screen.queryByText('actions.currentIdentity'))).toBe(!action)
  },
)

it('signs in as another user only after an explicit action, verified identity switch and encrypted persistence', async () => {
  let finish!: () => void
  mocks.flush.mockReturnValue(
    new Promise<void>((resolve) => {
      finish = resolve
    }),
  )
  render(<GeneratedCredentialDialog />)
  expect(mocks.change).not.toHaveBeenCalled()
  click('keyResult.signInAs')
  await waitFor(() => expect(mocks.flush).toHaveBeenCalled())
  expect(mocks.change).toHaveBeenCalledWith({
    ...alice,
    allowLegacyIdentityFallback: true,
    preserveProfile: true,
  })
  expect(mocks.navigate).not.toHaveBeenCalled()
  finish()
  await waitFor(() =>
    expect(mocks.navigate).toHaveBeenCalledWith({ to: '/home' }),
  )
  expect(mocks.clear).toHaveBeenCalled()
})

it('applies a rotated key of the current user without leaving the page', async () => {
  mocks.credential = rotated
  render(<GeneratedCredentialDialog />)
  click('keyResult.useNewKey')
  await waitFor(() => expect(mocks.clear).toHaveBeenCalled())
  expect(mocks.change).toHaveBeenCalledWith(expect.objectContaining(rotated))
  expect(mocks.flush).toHaveBeenCalled()
  expect(mocks.navigate).not.toHaveBeenCalled()
})

it('stays on the credential result when persistence fails', async () => {
  mocks.flush.mockRejectedValue(new Error('write-failed'))
  render(<GeneratedCredentialDialog />)
  click('keyResult.signInAs')
  await waitFor(() => expect(mocks.flush).toHaveBeenCalled())
  expect(mocks.navigate).not.toHaveBeenCalled()
  expect(mocks.clear).not.toHaveBeenCalled()
})
