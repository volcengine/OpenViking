import { OV_PATHS } from '@openviking/react/client'
import { getOvClient, isOvClientError } from '#/shared/api/ov-client/index'
import { normalizeReadContent } from '#/shared/lib/viking-fs'

const textPaths = new Set<string>([
  OV_PATHS.contentRead,
  OV_PATHS.contentAbstract,
  OV_PATHS.contentOverview,
])

const binaryPaths = new Set<string>([
  OV_PATHS.contentDownload,
  OV_PATHS.packExport,
  OV_PATHS.packBackup,
])

const forwardedHeaders = ['content-type', 'x-request-id', 'x-tt-logid'] as const

function pickResponseHeaders(
  headers: Record<string, unknown> | undefined,
): Headers {
  const result = new Headers()
  if (!headers) return result
  for (const name of forwardedHeaders) {
    const value = headers[name]
    if (typeof value === 'string' && value) result.set(name, value)
  }
  return result
}

async function readErrorEnvelopeBody(body: unknown): Promise<string | null> {
  if (body instanceof Blob) {
    try {
      return await body.text()
    } catch {
      return null
    }
  }
  if (body instanceof ReadableStream) {
    const reader = body.getReader()
    try {
      const chunks: Uint8Array[] = []
      let total = 0
      const maxBytes = 64 * 1024
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        if (value instanceof Uint8Array) {
          total += value.byteLength
          if (total > maxBytes) {
            await reader.cancel()
            return null
          }
          chunks.push(value)
        }
      }
      const merged = new Uint8Array(total)
      let offset = 0
      for (const chunk of chunks) {
        merged.set(chunk, offset)
        offset += chunk.byteLength
      }
      return new TextDecoder().decode(merged)
    } catch {
      try {
        await reader.cancel()
      } catch {
        // Ignore stream cancellation failures.
      }
      return null
    } finally {
      reader.releaseLock()
    }
  }
  return null
}

export const requestStudioModule: typeof fetch = async (input, init) => {
  // Use the same scoped Axios client as the rest of Studio, including its
  // credential, gateway and request logging behavior.
  const url = new URL(String(input), window.location.origin)
  const binary = binaryPaths.has(url.pathname)
  const streaming = new Headers(init?.headers)
    .get('accept')
    ?.includes('text/event-stream')
  try {
    const { status, data, headers } = await getOvClient().instance.request({
      url: url.pathname + url.search,
      method: init?.method ?? 'GET',
      data: init?.body,
      headers: Object.fromEntries(new Headers(init?.headers)),
      signal: init?.signal ?? undefined,
      responseType: binary ? 'blob' : streaming ? 'stream' : undefined,
      // XHR buffers SSE until completion. Axios' fetch adapter preserves both
      // the readable body and Studio's existing request interceptors.
      ...(streaming ? { adapter: 'fetch' } : {}),
    })
    const responseHeaders = pickResponseHeaders(
      headers as Record<string, unknown> | undefined,
    )
    if (status === 204 || status === 205)
      return new Response(null, { status, headers: responseHeaders })
    if (streaming)
      return new Response(data as ReadableStream, {
        status,
        headers: responseHeaders,
      })
    if (binary) {
      const blob = data as Blob
      if (!responseHeaders.has('content-type') && blob.type) {
        responseHeaders.set('content-type', blob.type)
      }
      return new Response(
        typeof blob.arrayBuffer === 'function'
          ? await blob.arrayBuffer()
          : blob,
        { status, headers: responseHeaders },
      )
    }
    const body =
      textPaths.has(url.pathname) &&
      data &&
      typeof data === 'object' &&
      'result' in data &&
      typeof data.result !== 'string'
        ? { ...data, result: normalizeReadContent(data.result) }
        : data
    return new Response(JSON.stringify(body), {
      status,
      headers: responseHeaders,
    })
  } catch (error) {
    if (!isOvClientError(error) || !error.statusCode) throw error
    const errorHeaders = new Headers()
    if (error.requestId) errorHeaders.set('x-request-id', error.requestId)
    const rawBody = await readErrorEnvelopeBody(error.responseBody)
    if (rawBody) {
      try {
        const parsed: unknown = JSON.parse(rawBody)
        if (
          parsed &&
          typeof parsed === 'object' &&
          'error' in parsed &&
          Boolean(parsed.error)
        ) {
          return new Response(JSON.stringify(parsed), {
            status: error.statusCode >= 400 ? error.statusCode : 400,
            headers: errorHeaders,
          })
        }
      } catch {
        // Fall back to the normalized client error envelope below.
      }
    }
    return new Response(
      JSON.stringify({
        status: 'error',
        error: {
          code: error.code,
          message: error.message,
          details: error.details,
        },
      }),
      {
        status: error.statusCode >= 400 ? error.statusCode : 400,
        headers: errorHeaders,
      },
    )
  }
}
