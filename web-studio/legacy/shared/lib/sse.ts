import i18n from '#legacy/i18n/core'

const EVENT_STREAM_CONTENT_TYPE = 'text/event-stream'

export interface SseMessage {
  id: string
  event: string
  data: string
  retry?: number
}

export type FetchSseOptions = Omit<RequestInit, 'signal'> & {
  signal?: AbortSignal
}

export class SseResponseError extends Error {
  readonly response: Response
  readonly responseBody: string

  constructor(response: Response, responseBody: string) {
    super(
      response.ok
        ? i18n.t('studio:errors.expectedEventStream', {
            contentType: EVENT_STREAM_CONTENT_TYPE,
          })
        : i18n.t('studio:errors.sseFailed', {
            status: response.status,
            detail: responseBody,
          }),
    )
    this.name = 'SseResponseError'
    this.response = response
    this.responseBody = responseBody
  }
}

interface SseEventBuilder {
  id: string
  event: string
  dataLines: string[]
  retry?: number
  hasFields: boolean
}

function createEventBuilder(): SseEventBuilder {
  return { id: '', event: '', dataLines: [], hasFields: false }
}

function applyLine(builder: SseEventBuilder, line: string): void {
  if (!line || line.startsWith(':')) return
  const colon = line.indexOf(':')
  const field = colon === -1 ? line : line.slice(0, colon)
  let value = colon === -1 ? '' : line.slice(colon + 1)
  if (value.startsWith(' ')) value = value.slice(1)

  if (field === 'event') {
    builder.event = value
    builder.hasFields = true
  } else if (field === 'data') {
    builder.dataLines.push(value)
    builder.hasFields = true
  } else if (field === 'id') {
    if (!value.includes('\0')) {
      builder.id = value
      builder.hasFields = true
    }
  } else if (field === 'retry') {
    if (/^\d+$/.test(value)) {
      builder.retry = Number.parseInt(value, 10)
      builder.hasFields = true
    }
  }
}

function flushEvent(builder: SseEventBuilder): SseMessage | null {
  if (!builder.hasFields) return null
  const message: SseMessage = {
    id: builder.id,
    event: builder.event,
    data: builder.dataLines.join('\n'),
    ...(builder.retry !== undefined ? { retry: builder.retry } : {}),
  }
  builder.id = ''
  builder.event = ''
  builder.dataLines = []
  builder.retry = undefined
  builder.hasFields = false
  return message
}

/**
 * Make a Fetch-compatible SSE request and expose its messages as an async
 * iterable. Unlike the browser EventSource API, this supports POST bodies,
 * custom headers, and AbortSignal.
 */
export async function* fetchSse(
  input: RequestInfo,
  { signal, headers, ...options }: FetchSseOptions = {},
): AsyncGenerator<SseMessage> {
  if (signal?.aborted) {
    throw (
      signal.reason ??
      new DOMException('The operation was aborted', 'AbortError')
    )
  }

  const mergedHeaders = new Headers(headers)
  if (!mergedHeaders.has('accept')) {
    mergedHeaders.set('accept', EVENT_STREAM_CONTENT_TYPE)
  }

  const response = await fetch(input, {
    ...options,
    headers: mergedHeaders,
    signal,
  })

  const contentType = (response.headers.get('content-type') ?? '').toLowerCase()
  if (!response.ok || !contentType.includes(EVENT_STREAM_CONTENT_TYPE)) {
    const responseBody = await response.text().catch(() => '')
    throw new SseResponseError(response, responseBody)
  }

  if (!response.body) return

  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let builder = createEventBuilder()
  let lineBuffer = ''
  let pendingCarriageReturn = false

  const consumeChunk = (text: string): SseMessage[] => {
    const emitted: SseMessage[] = []
    let start = 0
    for (let i = 0; i < text.length; i += 1) {
      const ch = text[i]
      if (pendingCarriageReturn) {
        pendingCarriageReturn = false
        if (ch === '\n') {
          start = i + 1
          continue
        }
      }
      if (ch === '\r' || ch === '\n') {
        const line = lineBuffer + text.slice(start, i)
        lineBuffer = ''
        if (line === '') {
          const message = flushEvent(builder)
          if (message) emitted.push(message)
        } else {
          applyLine(builder, line)
        }
        if (ch === '\r') {
          pendingCarriageReturn = true
        }
        start = i + 1
      }
    }
    if (start < text.length) {
      lineBuffer += text.slice(start)
    }
    return emitted
  }

  try {
    while (true) {
      const { value, done } = await reader.read()
      if (done) break

      const text = decoder.decode(value, { stream: true })
      for (const message of consumeChunk(text)) {
        yield message
      }
    }

    const tail = decoder.decode()
    if (tail) {
      for (const message of consumeChunk(tail)) {
        yield message
      }
    }
    // Per the EventSource specification, an event is only dispatched on an
    // empty line; discard any incomplete trailing block on abrupt EOF.
    builder = createEventBuilder()
  } finally {
    await reader.cancel().catch(() => undefined)
  }
}
