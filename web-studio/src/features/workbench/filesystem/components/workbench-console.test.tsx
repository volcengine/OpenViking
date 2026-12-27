// @vitest-environment jsdom

import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'

import { WorkbenchConsole } from './workbench-console'

const mocks = vi.hoisted(() => ({
  request: vi.fn(),
  invalidateAll: vi.fn(),
}))

vi.mock('@tanstack/react-query', () => ({
  useQueryClient: () => ({ invalidateQueries: vi.fn() }),
}))

vi.mock('#/features/connection/hooks/use-app-connection', () => ({
  useAppConnection: () => ({ identityScopeKey: 'test-identity' }),
}))
vi.mock('#/features/workbench/resources/hooks/viking-fm', () => ({
  useInvalidateVikingFs: () => ({ invalidateAll: mocks.invalidateAll }),
}))
vi.mock('#/shared/api/ov-client/index', () => ({
  getOvClient: () => ({ instance: { request: mocks.request } }),
  isOvClientError: () => false,
}))

afterEach(() => {
  cleanup()
  window.sessionStorage.clear()
  mocks.request.mockReset()
  mocks.invalidateAll.mockReset()
})

it('uses the Console shortcuts and routes its commands through Studio’s data client', async () => {
  const onOpenResource = vi.fn()
  const uri = 'viking://resources/notes.md'
  mocks.request.mockResolvedValue({
    status: 200,
    data: { status: 'ok', result: [{ name: 'notes.md', uri }] },
  })
  render(<WorkbenchConsole onOpenResource={onOpenResource} toolbar={null} />)
  expect(document.querySelector('.ov-console__modes')).toBeNull()
  expect(document.querySelector('.ov-viking-bot')).toBeNull()
  const input = await screen.findByRole('textbox')
  fireEvent.click(screen.getByRole('button', { name: /^compile/i }))
  expect(input).toHaveProperty(
    'value',
    'ov compile create --compile-name <name> --from <source-uri> --to <target-uri> --skill <skill-uri>',
  )
  expect(mocks.request).not.toHaveBeenCalled()

  fireEvent.change(input, { target: { value: 'ov ls' } })
  fireEvent.keyDown(input, { key: 'Enter' })
  await waitFor(() => expect(mocks.request).toHaveBeenCalledTimes(1))

  const request = mocks.request.mock.lastCall?.[0]
  const url = new URL(request.url, window.location.origin)
  expect(url.pathname).toBe('/api/v1/fs/ls')
  expect(url.searchParams.get('uri')).toBe('viking://')
  expect(request.method).toBe('GET')
  expect(request.signal).toBeInstanceOf(AbortSignal)
  const link = await screen.findByRole('link', { name: /notes\.md/ })
  expect(link.getAttribute('href')).toBe(uri)
  expect(onOpenResource).not.toHaveBeenCalled()
  fireEvent.click(link)
  expect(onOpenResource).toHaveBeenCalledExactlyOnceWith(uri)
  expect(mocks.request).toHaveBeenCalledTimes(1)
  expect(mocks.invalidateAll).not.toHaveBeenCalled()
})

it('reuses the Idempotency-Key when retrying a compile command after a lost response', async () => {
  mocks.request
    .mockRejectedValueOnce(new Error('network lost'))
    .mockResolvedValueOnce({
      status: 200,
      data: { status: 'ok', result: { task_id: 'task-1', status: 'pending' } },
    })

  render(<WorkbenchConsole onOpenResource={vi.fn()} toolbar={null} />)
  const input = await screen.findByRole('textbox')
  const cmd =
    'ov compile --from viking://resources/a --to viking://resources/b --skill viking://system/compile/example-skills/demo'

  fireEvent.change(input, { target: { value: cmd } })
  fireEvent.keyDown(input, { key: 'Enter' })
  await waitFor(() => expect(mocks.request).toHaveBeenCalledTimes(1))

  fireEvent.change(input, { target: { value: cmd } })
  fireEvent.keyDown(input, { key: 'Enter' })
  await waitFor(() => expect(mocks.request).toHaveBeenCalledTimes(2))

  const firstHeaders = mocks.request.mock.calls[0][0].headers as Record<
    string,
    string
  >
  const secondHeaders = mocks.request.mock.calls[1][0].headers as Record<
    string,
    string
  >
  expect(firstHeaders['idempotency-key']).toBeTruthy()
  expect(secondHeaders['idempotency-key']).toBe(firstHeaders['idempotency-key'])
})

it('preserves raw /messages.jsonl content when read via CLI command mode', async () => {
  const rawJsonl = [
    JSON.stringify({
      id: 'sys-1',
      role: 'system',
      parts: [{ type: 'text', text: 'system prompt' }],
      created_at: '2026-09-13T00:00:00Z',
    }),
    JSON.stringify({
      id: 'u-1',
      role: 'user',
      parts: [{ type: 'text', text: 'hello' }],
      created_at: '2026-09-13T00:00:01Z',
    }),
  ].join('\n')
  mocks.request.mockResolvedValue({
    status: 200,
    data: { status: 'ok', result: rawJsonl },
  })

  render(
    <WorkbenchConsole
      mode="command"
      onModeChange={vi.fn()}
      conversation={{}}
      onOpenResource={vi.fn()}
      toolbar={null}
    />,
  )
  const input = await screen.findByRole('textbox')
  fireEvent.change(input, {
    target: { value: 'ov read viking://session/s1/messages.jsonl' },
  })
  fireEvent.keyDown(input, { key: 'Enter' })

  await waitFor(() => expect(mocks.request).toHaveBeenCalledTimes(1))
  expect(await screen.findByText(/system prompt/)).toBeTruthy()
})
