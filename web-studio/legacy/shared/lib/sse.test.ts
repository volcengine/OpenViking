import { fetchSse, SseResponseError } from '#legacy/shared/lib/sse'
import { afterEach, describe, expect, it, vi } from 'vitest'

function streamFromChunks(chunks: string[]): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder()
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(encoder.encode(chunk))
      }
      controller.close()
    },
  })
}

describe('legacy fetchSse', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('parses mixed CRLF/LF delimiters, split chunks, and case-insensitive Content-Type', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(
        streamFromChunks([
          ': keepalive\r\n',
          'event: content_delta\r\ndata: hello\r\n',
          '\n',
          'id: 2\n',
          'data: line1\r',
          '\ndata: line2\n\r\n',
          'event: done\rdata: ok\r\r',
        ]),
        {
          status: 200,
          headers: { 'Content-Type': 'Text/Event-Stream; charset=utf-8' },
        },
      ),
    )

    const messages = []
    for await (const msg of fetchSse('http://example.test/stream')) {
      messages.push(msg)
    }

    expect(messages).toEqual([
      { id: '', event: 'content_delta', data: 'hello' },
      { id: '2', event: '', data: 'line1\nline2' },
      { id: '', event: 'done', data: 'ok' },
    ])
  })

  it('discards incomplete trailing event without terminating blank line on abrupt EOF', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(
        streamFromChunks([
          'event: response\ndata: complete\n\n',
          'event: content_delta\ndata: truncated',
        ]),
        {
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
        },
      ),
    )

    const messages = []
    for await (const msg of fetchSse('http://example.test/stream')) {
      messages.push(msg)
    }

    expect(messages).toEqual([
      { id: '', event: 'response', data: 'complete' },
    ])
  })

  it('throws SseResponseError for non-event-stream responses', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response('{"error":"bad"}', {
        status: 500,
        headers: { 'content-type': 'application/json' },
      }),
    )

    await expect(async () => {
      for await (const _msg of fetchSse('http://example.test/stream')) {
        // should throw before yielding
      }
    }).rejects.toBeInstanceOf(SseResponseError)
  })
})
