import type {
  AdminAuditEntry,
  AdminSettings,
  AdminSettingsResult,
  AdminStatus,
} from '#/features/superagent/lib/types'

// Where the OVSA daemon's admin API is, and the optional bearer token it
// requires. Kept in this browser only: the token is a local operator secret and
// never leaves the page except to the daemon itself.
export type AdminConnection = {
  baseUrl: string
  token: string
}

export const ADMIN_CONNECTION_STORAGE_KEY = 'ov_superagent_admin_connection'

const DEFAULT_PORT = 3738

function loopbackHost(): string {
  if (typeof window === 'undefined') return '127.0.0.1'
  const { hostname } = window.location
  if (hostname === 'localhost' || hostname === '127.0.0.1') return hostname
  return '127.0.0.1'
}

export function defaultAdminBaseUrl(): string {
  return `http://${loopbackHost()}:${DEFAULT_PORT}`
}

export function normalizeBaseUrl(value: string): string {
  return value.trim().replace(/\/+$/, '')
}

export function loadAdminConnection(): AdminConnection {
  const fallback = { baseUrl: defaultAdminBaseUrl(), token: '' }
  if (typeof localStorage === 'undefined') return fallback
  try {
    const raw = localStorage.getItem(ADMIN_CONNECTION_STORAGE_KEY)
    if (!raw) return fallback
    const parsed: unknown = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object') return fallback
    const { baseUrl, token } = parsed as Record<string, unknown>
    return {
      baseUrl:
        typeof baseUrl === 'string' && baseUrl.trim()
          ? normalizeBaseUrl(baseUrl)
          : fallback.baseUrl,
      token: typeof token === 'string' ? token : '',
    }
  } catch {
    return fallback
  }
}

export function saveAdminConnection(connection: AdminConnection): void {
  if (typeof localStorage === 'undefined') return
  try {
    localStorage.setItem(
      ADMIN_CONNECTION_STORAGE_KEY,
      JSON.stringify({
        baseUrl: normalizeBaseUrl(connection.baseUrl),
        token: connection.token,
      }),
    )
  } catch {
    // A browser that refuses storage still gets a working page for this visit.
  }
}

// The failure a page shows: unreachable, refused, or a daemon answer it must
// act on (401 when a token is configured, 409 when the settings moved).
export class AdminApiError extends Error {
  status: number
  code: string

  constructor(message: string, status: number, code: string) {
    super(message)
    this.name = 'AdminApiError'
    this.status = status
    this.code = code
  }
}

async function adminRequest<T>(
  connection: AdminConnection,
  path: string,
  init: RequestInit = {},
): Promise<T> {
  const base = normalizeBaseUrl(connection.baseUrl)
  if (!base) throw new AdminApiError('missing base url', 0, 'invalid_base_url')
  const headers = new Headers(init.headers)
  headers.set('accept', 'application/json')
  if (connection.token.trim()) {
    headers.set('authorization', `Bearer ${connection.token.trim()}`)
  }
  if (init.body !== undefined) headers.set('content-type', 'application/json')
  let response: Response
  try {
    response = await fetch(`${base}/api/v1/admin${path}`, {
      ...init,
      headers,
      signal: AbortSignal.timeout(8_000),
    })
  } catch (error) {
    throw new AdminApiError(
      error instanceof Error ? error.message : 'request failed',
      0,
      'unreachable',
    )
  }
  const text = await response.text()
  let body: unknown = null
  if (text) {
    try {
      body = JSON.parse(text)
    } catch {
      throw new AdminApiError(
        'invalid response',
        response.status,
        'invalid_json',
      )
    }
  }
  if (!response.ok) {
    const record =
      body && typeof body === 'object' ? (body as Record<string, unknown>) : {}
    throw new AdminApiError(
      typeof record.error === 'string'
        ? record.error
        : `HTTP ${response.status}`,
      response.status,
      typeof record.error === 'string' ? record.error : 'request_failed',
    )
  }
  return body as T
}

export function fetchAdminStatus(
  connection: AdminConnection,
): Promise<AdminStatus> {
  return adminRequest<AdminStatus>(connection, '/status')
}

export function fetchAdminSettings(
  connection: AdminConnection,
): Promise<AdminSettings> {
  return adminRequest<AdminSettings>(connection, '/settings')
}

export function saveAdminSettings(
  connection: AdminConnection,
  body: {
    revision: string
    router: Partial<{ runtime: string; model: string; effort: string }>
    worker: Partial<{
      runtime: string
      model: string
      effort: string
      slots: number
      reservedSlots: number
    }>
  },
): Promise<AdminSettingsResult> {
  return adminRequest<AdminSettingsResult>(connection, '/settings', {
    method: 'PUT',
    body: JSON.stringify(body),
  })
}

export function fetchAdminAudit(
  connection: AdminConnection,
  limit = 20,
): Promise<{ entries: AdminAuditEntry[] }> {
  return adminRequest<{ entries: AdminAuditEntry[] }>(
    connection,
    `/audit?limit=${limit}`,
  )
}
