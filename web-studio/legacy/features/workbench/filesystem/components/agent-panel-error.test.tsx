// @vitest-environment jsdom
import { AgentPanel } from '#legacy/features/workbench/filesystem/components/agent-panel'
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

const m = vi.hoisted(() => ({ create: vi.fn() }))
const api = vi.hoisted(() => ({ addMessage: vi.fn() }))
// History writes go through axios rather than fetch, so hold addMessage itself
// to control when a turn's persistence settles. Streaming stays real.
vi.mock(
  '#legacy/features/workbench/sessions/lib/api',
  async (importOriginal) => {
    const actual =
      await importOriginal<
        typeof import('#legacy/features/workbench/sessions/lib/api')
      >()
    return { ...actual, addMessage: api.addMessage }
  },
)
vi.mock(
  '#legacy/features/workbench/sessions/lib/use-default-conversation-titles',
  () => ({ useDefaultConversationTitles: vi.fn() }),
)
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: { error?: string; returnObjects?: boolean }) =>
      options?.returnObjects
        ? []
        : options?.error
          ? `${key}: ${options.error}`
          : key,
  }),
}))
vi.mock('#legacy/features/connection/hooks/use-app-connection', () => ({
  useAppConnection: () => ({ identityScopeKey: 'test' }),
}))
vi.mock('#legacy/features/workbench/sessions/lib/use-session-titles', () => ({
  useSessionTitles: () => ({
    getTitle: (id: string) => id,
    setTitle: vi.fn(),
    removeTitle: vi.fn(),
  }),
  setSessionTitle: vi.fn(),
}))
vi.mock('#legacy/features/workbench/sessions/lib/use-sessions', () => ({
  useBotHealth: () => ({ isLoading: false, isError: false, refetch: vi.fn() }),
  useDeleteSession: () => ({
    mutateAsync: vi.fn(),
    reset: vi.fn(),
    isPending: false,
  }),
  useCreateSession: () => ({ mutateAsync: m.create }),
  useSessionListByRecency: () => ({ data: [], isLoading: false }),
  useSessionMessages: () => ({ data: undefined }),
}))

beforeEach(() => {
  Element.prototype.scrollIntoView = vi.fn()
  window.localStorage.clear()
  m.create.mockReset().mockImplementation(async (id: string) => ({
    session_id: id,
  }))
  api.addMessage.mockReset().mockResolvedValue({})
})
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  document.body.innerHTML = ''
})

function sseResponse(events: unknown[]) {
  return new Response(
    events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(''),
    { status: 200, headers: { 'content-type': 'text/event-stream' } },
  )
}

function renderPanel(fetchMock: ReturnType<typeof vi.fn>) {
  vi.stubGlobal('fetch', fetchMock)
  const toolbar = document.createElement('div')
  document.body.append(toolbar)
  render(
    <AgentPanel
      toolbarContainer={toolbar}
      onSessionChange={vi.fn()}
      onOpenResource={vi.fn()}
    />,
  )
}

async function send(text: string) {
  fireEvent.change(screen.getByRole('textbox'), { target: { value: text } })
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'chat.send' }))
  })
}

async function sendWithResponse(response: Response) {
  renderPanel(vi.fn().mockResolvedValue(response))
  await send('hi')
  return screen.findByRole('alert')
}

it('shows the parsed message when the chat request is rejected', async () => {
  const body = {
    status: 'error',
    error: { code: 'UNAUTHENTICATED', message: 'Missing API Key.' },
  }
  const alert = await sendWithResponse(
    new Response(JSON.stringify(body), {
      status: 401,
      headers: { 'content-type': 'application/json' },
    }),
  )
  expect(alert.textContent).toContain('Missing API Key.')
  expect(alert.textContent).not.toContain('UNAUTHENTICATED')
})

it('shows an error event received from the chat stream', async () => {
  const event = {
    event: 'error',
    data: JSON.stringify({ error: 'Bot service unavailable: boom' }),
  }
  const alert = await sendWithResponse(
    new Response(`data: ${JSON.stringify(event)}\n\n`, {
      status: 200,
      headers: { 'content-type': 'text/event-stream' },
    }),
  )
  expect(alert.textContent).toContain('Bot service unavailable: boom')
  expect(alert.textContent).not.toContain('{')
})

it('stops streaming on an error event and clears it on a successful retry', async () => {
  renderPanel(
    vi
      .fn()
      .mockResolvedValueOnce(
        sseResponse([
          { event: 'content_delta', data: 'partial answer' },
          {
            event: 'error',
            data: JSON.stringify({ error: 'Bot service unavailable: boom' }),
          },
          { event: 'content_delta', data: 'must not be rendered' },
        ]),
      )
      .mockResolvedValueOnce(
        sseResponse([
          { event: 'content_delta', data: 'recovered answer' },
          { event: 'response', data: 'recovered answer' },
        ]),
      ),
  )

  await send('hi')
  const alert = await screen.findByRole('alert')
  expect(alert.textContent).toContain('Bot service unavailable: boom')
  // The throw on the error event ends the stream: later deltas are dropped.
  expect(document.body.textContent).not.toContain('must not be rendered')

  await send('again')
  await waitFor(() => {
    expect(document.body.textContent).toContain('recovered answer')
  })
  expect(screen.queryByRole('alert')).toBeNull()
})

it('opens a new stream when retrying while the failed turn is still saving history', async () => {
  let releaseHistory!: () => void
  const pendingHistory = new Promise<unknown>((resolve) => {
    releaseHistory = () => resolve({})
  })
  // The failed turn's history write stays pending across the retry.
  api.addMessage.mockImplementationOnce(() => pendingHistory)

  let chatStreams = 0
  renderPanel(
    vi.fn((input: RequestInfo | URL) => {
      if (!String(input).includes('/bot/v1/chat/stream')) {
        return Promise.resolve(Response.json({ status: 'ok', result: {} }))
      }
      chatStreams += 1
      return Promise.resolve(
        chatStreams === 1
          ? sseResponse([
              { event: 'content_delta', data: 'partial answer' },
              {
                event: 'error',
                data: JSON.stringify({
                  error: 'Bot service unavailable: boom',
                }),
              },
            ])
          : sseResponse([
              { event: 'content_delta', data: 'recovered answer' },
              { event: 'response', data: 'recovered answer' },
            ]),
      )
    }),
  )

  await send('hi')
  const alert = await screen.findByRole('alert')
  expect(alert.textContent).toContain('Bot service unavailable: boom')
  expect(api.addMessage).toHaveBeenCalledTimes(1)

  await send('again')
  await waitFor(() => {
    expect(chatStreams).toBe(2)
  })
  releaseHistory()
  await waitFor(() => {
    expect(document.body.textContent).toContain('recovered answer')
  })
  expect(screen.queryByRole('alert')).toBeNull()
})

function controllableStream() {
  const encoder = new TextEncoder()
  let stream!: ReadableStreamDefaultController<Uint8Array>
  const response = new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        stream = controller
      },
    }),
    { headers: { 'content-type': 'text/event-stream' } },
  )
  return {
    response,
    emit(event: string, data: string) {
      stream.enqueue(
        encoder.encode(`data: ${JSON.stringify({ event, data })}\n\n`),
      )
    },
    close() {
      stream.close()
    },
  }
}

it.each([true, false])(
  'preserves user input when a stream errors before steer accepted=%s resolves',
  async (accepted) => {
    const first = controllableStream()
    let settleSteer!: (r: Response) => void
    const steer = new Promise<Response>((resolve) => {
      settleSteer = resolve
    })
    let steerCalls = 0
    renderPanel(
      vi.fn((input: RequestInfo | URL) => {
        if (String(input).endsWith('/steer')) {
          steerCalls++
          return steer
        }
        return Promise.resolve(first.response)
      }),
    )

    await send('initial request')
    await act(async () => first.emit('content_delta', 'first output'))
    await screen.findByText('first output')
    await send('synthetic follow-up')
    expect(steerCalls).toBe(1)
    expect((screen.getByRole('textbox') as HTMLTextAreaElement).value).toBe(
      'synthetic follow-up',
    )

    await act(async () => {
      first.emit('error', JSON.stringify({ error: 'synthetic stream error' }))
      first.close()
    })
    await act(async () => settleSteer(Response.json({ accepted })))
    await screen.findByRole('alert')

    await waitFor(() => {
      const writes = api.addMessage.mock.calls.filter(
        (args) => args[1] === 'user' && args[2] === 'synthetic follow-up',
      )
      expect(writes).toHaveLength(accepted ? 1 : 0)
      expect((screen.getByRole('textbox') as HTMLTextAreaElement).value).toBe(
        accepted ? '' : 'synthetic follow-up',
      )
    })
    if (accepted) expect(screen.getByText('synthetic follow-up')).toBeTruthy()
    else
      expect(
        screen.queryByText('synthetic follow-up', { selector: 'div' }),
      ).toBeNull()
  },
)

it('keeps receiving retry deltas after the failed turn finishes persisting', async () => {
  const first = controllableStream()
  const retry = controllableStream()
  let finishOldWrite!: (value: object) => void
  api.addMessage.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finishOldWrite = resolve
      }),
  )
  const fetchMock = vi
    .fn()
    .mockResolvedValueOnce(first.response)
    .mockResolvedValueOnce(retry.response)
  renderPanel(fetchMock)
  await send('initial message')
  await act(async () => {
    first.emit('content_delta', 'first output')
    first.emit('error', JSON.stringify({ error: 'synthetic stream error' }))
    first.close()
  })
  await screen.findByRole('alert')
  expect(api.addMessage).toHaveBeenCalledTimes(1)
  await send('retry message')
  await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2))
  await act(async () => retry.emit('content_delta', 'retry before'))
  await screen.findByText('retry before')
  await act(async () => finishOldWrite({}))
  expect(screen.getByRole('button', { name: 'chat.cancel' })).toBeTruthy()
  await act(async () => retry.emit('content_delta', ' and after'))
  await screen.findByText('retry before and after')
  expect(screen.queryByRole('alert')).toBeNull()
  await act(async () => {
    retry.emit('response', 'retry before and after')
    retry.close()
  })
})
