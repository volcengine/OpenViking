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

function parseSseBlock(block: string): SseMessage | null {
  let id = ''
  let event = ''
  const dataLines: string[] = []
  let retry: number | undefined

  for (const rawLine of block.split(/\r\n|\r|\n/)) {
    if (!rawLine || rawLine.startsWith(':')) continue
    const colon = rawLine.indexOf(':')
    const field = colon === -1 ? rawLine : rawLine.slice(0, colon)
    let value = colon === -1 ? '' : rawLine.slice(colon + 1)
    if (value.startsWith(' ')) value = value.slice(1)

    if (field === 'event') {
      event = value
    } else if (field === 'data') {
      dataLines.push(value)
    } else if (field === 'id') {
      id = value
    } else if (field === 'retry') {
      const parsed = Number.parseInt(value, 10)
      if (!Number.isNaN(parsed)) retry = parsed
    }
  }

  if (dataLines.length === 0 && !event && !id && retry === undefined) {
    return null
  }

  return {
    id,
    event,
    data: dataLines.join('\n'),
    ...(retry !== undefined ? { retry } : {}),
  }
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

  const contentType = response.headers.get('content-type') ?? ''
  if (!response.ok || !contentType.includes(EVENT_STREAM_CONTENT_TYPE)) {
    const responseBody = await response.text().catch(() => '')
    throw new SseResponseError(response, responseBody)
  }

  if (!response.body) return

  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''

  try {
    while (true) {
      const { value, done } = await reader.read()
      if (done) break

      buffer += decoder.decode(value, { stream: true })
      const blocks = buffer.split(/\r\n\r\n|\n\n|\r\r/)
      buffer = blocks.pop() ?? ''

      for (const block of blocks) {
        const message = parseSseBlock(block)
        if (message) yield message
      }
    }

    buffer += decoder.decode()
    if (buffer.trim()) {
      const message = parseSseBlock(buffer)
      if (message) yield message
    }
  } finally {
    await reader.cancel().catch(() => undefined)
  }
}
