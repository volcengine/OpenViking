import type {
  KeyHeader,
  Protocol,
  Upstream,
  UpstreamInput,
  Vendor,
} from '#legacy/features/admin/gateway/lib/api'
import type {
  FieldIssue,
  NumberRule,
  ValidationErrors,
} from '#legacy/features/admin/gateway/lib/validation'
import {
  checkNumber,
  checkRequired,
  collect,
} from '#legacy/features/admin/gateway/lib/validation'

/** A new upstream; identical to the gateway's own defaults. */
export const UPSTREAM_DEFAULTS: UpstreamInput = {
  name: '',
  protocol: 'chat',
  base_url: '',
  append_endpoint_path: true,
  models_url: null,
  api_key: '',
  auth_mode: 'managed',
  key_header: 'authorization',
  headers: {},
  models: [],
  aliases: {},
  enabled: true,
  failover: false,
  vendor: 'generic',
  allow_gateway_tools: true,
  replay_reasoning: null,
  coding_plan: false,
  allow_coding_plan: false,
  cache_min_tokens: 1024,
  context_windows: {},
  prices: {},
  currency: '',
}

export const PROTOCOLS: Protocol[] = ['anthropic', 'chat', 'responses']
export const KEY_HEADERS: KeyHeader[] = [
  'authorization',
  'api-key',
  'x-api-key',
]
/** Where the gateway fills in the upstream key when sending. */
export const KEY_PLACEHOLDER = '{api_key}'
/** Provider families the gateway treats differently; Generic is all others. */
export const VENDORS: Vendor[] = [
  'generic',
  'anthropic',
  'openai',
  'deepseek',
  'ark',
  'byteplus',
]

/**
 * Volcano Engine Ark and BytePlus ModelArk, its international edition, which
 * share Ark's paths and prompt caching.
 */
export const ARK_VENDORS: Vendor[] = ['ark', 'byteplus']

/**
 * Providers whose models expect their reasoning back in later turns; the
 * gateway restores reasoning for them unless the upstream turns it off.
 */
export const REASONING_VENDORS: Vendor[] = ['deepseek', 'ark', 'byteplus']

/** Whether the gateway restores dropped reasoning for this upstream. */
export function replaysReasoning(
  upstream: Pick<UpstreamInput, 'vendor' | 'replay_reasoning'>,
): boolean {
  return (
    upstream.replay_reasoning ?? REASONING_VENDORS.includes(upstream.vendor)
  )
}

/**
 * The stored setting for a switch at `checked`: null while it matches the
 * vendor default, so the upstream keeps following its vendor.
 */
export function replayReasoningSetting(
  vendor: Vendor,
  checked: boolean,
): boolean | null {
  return checked === REASONING_VENDORS.includes(vendor) ? null : checked
}

/** Client endpoint each protocol serves on the gateway. */
export const PROTOCOL_PATHS: Record<Protocol, string> = {
  anthropic: '/v1/messages',
  chat: '/v1/chat/completions',
  responses: '/v1/responses',
}

/** Header names the gateway refuses to forward from an upstream. */
export const RESERVED_HEADERS = [
  'host',
  'content-length',
  'transfer-encoding',
  'connection',
]

/** Header clients send their own provider key in, for passthrough upstreams. */
export const UPSTREAM_KEY_HEADER = 'X-OpenViking-Upstream-Key'

export const UPSTREAM_LIMITS = {
  cache_min_tokens: { min: 0, integer: true, unit: 'tokens' },
  context_window: { min: 1024, integer: true, unit: 'tokens' },
} satisfies Record<string, NumberRule>

/**
 * Save body for an existing upstream: omit priority to preserve its current
 * routing position, and leave secrets blank to keep their stored values.
 */
export function toUpstreamInput(upstream: Upstream): UpstreamInput {
  const input: Record<string, unknown> = {
    ...UPSTREAM_DEFAULTS,
    ...upstream,
    api_key: '',
    headers: Object.fromEntries(
      (upstream.header_names ?? []).map((name) => [name, '']),
    ),
  }
  for (const field of [
    'id',
    'revision',
    'has_api_key',
    'header_names',
    'priority',
  ]) {
    delete input[field]
  }
  return input as UpstreamInput
}

/** The gateway's routing order, including disabled upstreams in their positions. */
export function routingOrder(list: readonly Upstream[]): Upstream[] {
  return [...list].sort(
    (left, right) =>
      right.priority - left.priority ||
      (left.id < right.id ? -1 : left.id > right.id ? 1 : 0),
  )
}

/** Move a row, assign the full list priorities n..1, and return only changed rows. */
export function reorderPriorities(
  list: readonly Upstream[],
  from: number,
  to: number,
): Upstream[] {
  if (from === to || !list[from] || !list[to]) return []
  const reordered = [...list]
  const [moved] = reordered.splice(from, 1)
  reordered.splice(to, 0, moved)
  return reordered.flatMap((upstream, index) => {
    const priority = reordered.length - index
    return upstream.priority === priority ? [] : [{ ...upstream, priority }]
  })
}

/** An unrestricted enabled row can accept requests intended for a later peer. */
export function mayShadow(list: readonly Upstream[], index: number): boolean {
  const upstream = list[index]
  return (
    upstream.enabled &&
    upstream.models.length === 0 &&
    list
      .slice(index + 1)
      .some((later) => later.enabled && later.protocol === upstream.protocol)
  )
}

/** Model names clients can request through this upstream: models plus alias names. */
export function servedModels(
  upstream: Pick<UpstreamInput, 'models' | 'aliases'>,
): string[] {
  return [...new Set([...upstream.models, ...Object.keys(upstream.aliases)])]
}

/** Braces other than `{api_key}`, or any brace in the scheme or host. */
function misplacedPlaceholder(value: string): boolean {
  const text = value.trim()
  const origin = /^[^/?]*\/\/[^/?]*/.exec(text)?.[0] ?? ''
  return /[{}]/.test(text.replaceAll(KEY_PLACEHOLDER, '') + origin)
}

/** True for an absolute http(s) URL without credentials or fragment. */
export function isValidBaseUrl(value: string): boolean {
  let url: URL
  try {
    url = new URL(value.trim())
  } catch {
    return false
  }
  return (
    (url.protocol === 'http:' || url.protocol === 'https:') &&
    Boolean(url.hostname) &&
    !url.username &&
    !url.password &&
    !value.includes('#') &&
    !misplacedPlaceholder(value)
  )
}

/** Why `isValidBaseUrl` refuses a URL. */
function urlIssue(value: string): FieldIssue {
  return {
    key: misplacedPlaceholder(value)
      ? 'validation.baseUrlPlaceholder'
      : 'validation.baseUrl',
  }
}

/** Splits off the query and the path's trailing slashes, as the gateway stores it. */
function splitBaseUrl(value: string): [base: string, query: string] {
  const [base, ...query] = value.trim().split('?')
  return [base.replace(/\/+$/, ''), query.length ? '?' + query.join('?') : '']
}

/** Upstream URL joining: OpenAI paths omit /v1; Anthropic paths retain it. */
export function upstreamUrl(
  baseUrl: string,
  protocol: Protocol,
  path: string,
  appendEndpointPath = true,
): string {
  const [base, query] = splitBaseUrl(baseUrl)
  if (!appendEndpointPath) {
    return base + path.slice(PROTOCOL_PATHS[protocol].length) + query
  }
  return (
    base +
    (protocol === 'anthropic' ? path : path.replace(/^\/v1(?=\/)/, '')) +
    query
  )
}

/** A likely URL mistake that the editor can fix without replacing a custom host. */
export function baseUrlCorrection(
  upstream: Pick<
    UpstreamInput,
    'base_url' | 'vendor' | 'protocol' | 'append_endpoint_path'
  >,
): { reason: 'anthropicVersion' | 'missingPath'; url: string } | undefined {
  if (!upstream.append_endpoint_path || !isValidBaseUrl(upstream.base_url))
    return undefined
  const [base, query] = splitBaseUrl(upstream.base_url)
  const path = new URL(base).pathname.replace(/\/+$/, '')
  if (upstream.protocol === 'anthropic' && path.endsWith('/v1')) {
    return { reason: 'anthropicVersion', url: base.slice(0, -3) + query }
  }
  if (
    upstream.protocol !== 'anthropic' &&
    !path &&
    ['openai', 'ark', 'byteplus'].includes(upstream.vendor)
  ) {
    return {
      reason: 'missingPath',
      url: base + (upstream.vendor === 'openai' ? '/v1' : '/api/v3') + query,
    }
  }
}

/** Whether two base URLs are the same address once the gateway stores them. */
export function sameBaseUrl(left: string, right: string): boolean {
  const normalize = (url: string) => url.trim().replace(/\/+$/, '')
  return normalize(left) === normalize(right)
}

/**
 * Whether the key would go somewhere new, which makes the gateway drop the
 * stored key and header values: another base URL, or a new model list URL.
 */
export function destinationChanged(
  input: Pick<UpstreamInput, 'base_url' | 'models_url'>,
  stored?: Pick<Upstream, 'base_url' | 'models_url'>,
): boolean {
  if (!stored) return false
  const modelsUrl = input.models_url?.trim()
  return (
    !sameBaseUrl(input.base_url, stored.base_url) ||
    Boolean(modelsUrl && modelsUrl !== stored.models_url)
  )
}

/**
 * The full URL requests for `protocol` go to, for the "Requests go to …" hint;
 * empty while the base URL is not valid yet.
 */
export function endpointPreview(
  upstream: Pick<
    UpstreamInput,
    'base_url' | 'vendor' | 'protocol' | 'append_endpoint_path'
  >,
  protocol: Protocol = upstream.protocol,
): string {
  if (!isValidBaseUrl(upstream.base_url)) return ''
  return upstreamUrl(
    upstream.base_url,
    protocol,
    PROTOCOL_PATHS[protocol],
    upstream.append_endpoint_path,
  )
}

/**
 * Checks an upstream before saving. Pass the stored upstream when editing so
 * blank secrets that will be kept are accepted. Keys are field names.
 */
export function validateUpstream(
  input: UpstreamInput,
  stored?: Upstream,
): ValidationErrors {
  const errors: ValidationErrors = {}
  collect(errors, 'name', checkRequired(input.name))
  collect(
    errors,
    'base_url',
    checkRequired(input.base_url) ??
      (isValidBaseUrl(input.base_url) ? undefined : urlIssue(input.base_url)),
  )
  if (baseUrlCorrection(input)?.reason === 'anthropicVersion') {
    collect(errors, 'base_url', {
      key: 'validation.anthropicBaseUrl',
    })
  }
  if (input.models_url?.trim() && !isValidBaseUrl(input.models_url)) {
    collect(errors, 'models_url', urlIssue(input.models_url))
  }
  const apiKey = input.api_key.trim()
  if (apiKey.startsWith('sk-ant-oat')) {
    collect(errors, 'api_key', { key: 'validation.subscriptionKey' })
  }
  // A new address drops the stored API key and header values.
  const addressChanged = destinationChanged(input, stored)
  if (
    input.auth_mode === 'managed' &&
    !apiKey &&
    (addressChanged || !stored?.has_api_key)
  ) {
    collect(errors, 'api_key', { key: 'validation.apiKeyRequired' })
  }
  const storedHeaders = addressChanged ? [] : (stored?.header_names ?? [])
  for (const [name, value] of Object.entries(input.headers)) {
    const values = { name }
    if (!name.trim() || /[\r\n]/.test(name + value)) {
      collect(errors, 'headers', { key: 'validation.headerInvalid', values })
    } else if (RESERVED_HEADERS.includes(name.trim().toLowerCase())) {
      collect(errors, 'headers', { key: 'validation.headerReserved', values })
    } else if (!value && !storedHeaders.includes(name)) {
      collect(errors, 'headers', { key: 'validation.headerValue', values })
    }
  }
  for (const [name, target] of Object.entries(input.aliases)) {
    if (!target.trim()) {
      collect(errors, 'aliases', {
        key: 'validation.aliasTarget',
        values: { name },
      })
    }
  }
  for (const [name, tokens] of Object.entries(input.context_windows)) {
    if (checkNumber(tokens, UPSTREAM_LIMITS.context_window)) {
      collect(errors, 'context_windows', {
        key: 'validation.contextWindow',
        values: { name, min: UPSTREAM_LIMITS.context_window.min },
      })
    }
  }
  for (const [name, price] of Object.entries(input.prices ?? {})) {
    if (!name.trim()) {
      collect(errors, 'prices', { key: 'validation.priceModel' })
    }
    const required = [price.input, price.output]
    const optional = [price.cache_read, price.cache_write].filter(
      (value) => value !== null && value !== undefined,
    )
    if (
      [...required, ...optional].some(
        (value) =>
          typeof value !== 'number' || !Number.isFinite(value) || value < 0,
      )
    ) {
      collect(errors, 'prices', {
        key: 'validation.priceValue',
        values: { name },
      })
    }
  }
  collect(
    errors,
    'cache_min_tokens',
    checkNumber(input.cache_min_tokens, UPSTREAM_LIMITS.cache_min_tokens),
  )
  return errors
}
