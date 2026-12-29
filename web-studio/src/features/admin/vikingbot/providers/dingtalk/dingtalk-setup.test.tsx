// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { DingTalkSetup } from './dingtalk-setup'

const api = vi.hoisted(() => ({
  createConnection: vi.fn(),
  getBotUsers: vi.fn(),
}))
vi.mock('#/features/admin/vikingbot/api', () => api)
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}))
vi.mock('#/features/connection/hooks/use-app-connection', () => ({
  useAppConnection: () => ({ identityScopeKey: 's', serverMode: 'api_key' }),
}))
afterEach(cleanup)

it('requires a sender scope and binds the app to the selected user', async () => {
  const connection = { id: 'one' }
  api.getBotUsers.mockResolvedValue([{ user_id: 'lily', available: true }])
  api.createConnection.mockResolvedValue(connection)
  const onChange = vi.fn()
  render(
    <QueryClientProvider client={new QueryClient()}>
      <DingTalkSetup onChange={onChange} onClose={vi.fn()} />
    </QueryClientProvider>,
  )
  fireEvent.change(screen.getByLabelText('dingtalkSetup.appKey'), {
    target: { value: ' ding-app ' },
  })
  fireEvent.change(screen.getByLabelText('dingtalkSetup.appSecret'), {
    target: { value: 'secret' },
  })
  await screen.findAllByText('lily')
  const submit = screen.getByRole<HTMLButtonElement>('button', {
    name: 'connect',
  })
  expect(submit.disabled).toBe(true)
  fireEvent.change(screen.getByLabelText('dingtalkSetup.allowedSenders'), {
    target: { value: 'staff-1, staff-2\nstaff-1' },
  })
  fireEvent.click(submit)
  await waitFor(() => expect(onChange).toHaveBeenCalledWith(connection))
  expect(api.createConnection).toHaveBeenCalledWith({
    type: 'dingtalk',
    credentials: { app_id: 'ding-app', app_secret: 'secret' },
    user_id: 'lily',
    settings: { allow_from: ['staff-1', 'staff-2'] },
  })
})
