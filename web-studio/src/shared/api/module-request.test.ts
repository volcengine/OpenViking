// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest'
import { requestStudioModule } from './module-request'

const mocks = vi.hoisted(() => ({
  request: vi.fn(),
  isOvClientError: vi.fn(() => false),
}))
vi.mock('#/shared/api/ov-client/index', () => ({
  getOvClient: () => ({ instance: { request: mocks.request } }),
  isOvClientError: mocks.isOvClientError,
}))
const request = mocks.request
afterEach(() => {
  vi.clearAllMocks()
  mocks.isOvClientError.mockReturnValue(false)
})

it('exposes SSE chunks before completion through the scoped Axios fetch adapter', async () => {
  let writer!: ReadableStreamDefaultController<Uint8Array>
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      writer = controller
    },
  })
  request.mockResolvedValue({
    status: 200,
    data: body,
    headers: { 'content-type': 'text/event-stream' },
  })
  const signal = new AbortController().signal
  const response = await requestStudioModule('/bot/v1/chat/stream', {
    method: 'POST',
    headers: { accept: 'text/event-stream' },
    body: JSON.stringify({ session_id: 'test', message: 'hello' }),
    signal,
  })
  expect(request).toHaveBeenCalledWith(
    expect.objectContaining({
      url: '/bot/v1/chat/stream',
      adapter: 'fetch',
      responseType: 'stream',
      signal,
    }),
  )
  expect(response.headers.get('content-type')).toBe('text/event-stream')
  const reader = response.body!.getReader()
  writer.enqueue(
    new TextEncoder().encode(
      'data: {"type":"reasoning","content":"thinking"}\n\n',
    ),
  )
  const first = await reader.read()
  expect(first.done).toBe(false)
  expect(new TextDecoder().decode(first.value)).toContain('thinking')
  writer.close()
  expect((await reader.read()).done).toBe(true)
})

it('preserves a non-SSE response type so the module can reject an invalid stream', async () => {
  request.mockResolvedValue({
    status: 200,
    data: new ReadableStream({
      start(c) {
        c.close()
      },
    }),
    headers: { 'content-type': 'application/json' },
  })
  const response = await requestStudioModule('/bot/v1/chat/stream', {
    headers: { accept: 'text/event-stream' },
  })
  expect(response.headers.get('content-type')).toBe('application/json')
})

it('treats pack export and backup responses as binary Blobs', async () => {
  const zipBlob = await new Response(
    new Uint8Array([0x50, 0x4b, 0x03, 0x04]),
  ).blob()
  request.mockResolvedValue({
    status: 200,
    data: zipBlob,
    headers: {
      'content-type': 'application/octet-stream',
      'x-request-id': 'req-1',
    },
  })
  const response = await requestStudioModule('/api/v1/pack/export', {
    method: 'POST',
    body: JSON.stringify({ uri: 'viking://resources/docs' }),
  })
  expect(request).toHaveBeenCalledWith(
    expect.objectContaining({
      url: '/api/v1/pack/export',
      responseType: 'blob',
    }),
  )
  expect(response.headers.get('x-request-id')).toBe('req-1')
  const bytes = new Uint8Array(await response.arrayBuffer())
  expect(Array.from(bytes)).toEqual([0x50, 0x4b, 0x03, 0x04])
})

it('decodes structured backend error envelopes from non-2xx Blob and Stream responses', async () => {
  mocks.isOvClientError.mockReturnValue(true)
  const payload = JSON.stringify({
    status: 'error',
    error: { code: 'RATE_LIMITED', message: 'Too many requests' },
  })
  request.mockRejectedValue({
    statusCode: 429,
    code: 'HTTP_ERROR',
    message: 'Request failed with status code 429',
    requestId: 'req-429',
    responseBody: new Blob([payload], { type: 'application/json' }),
  })
  const response = await requestStudioModule(
    '/api/v1/content/download?uri=viking://resources/a',
    {
      method: 'GET',
    },
  )
  expect(response.status).toBe(429)
  expect(response.headers.get('x-request-id')).toBe('req-429')
  await expect(response.json()).resolves.toEqual({
    status: 'error',
    error: { code: 'RATE_LIMITED', message: 'Too many requests' },
  })
})
