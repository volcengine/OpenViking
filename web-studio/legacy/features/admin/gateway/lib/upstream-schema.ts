import type {
  KeyHeader,
  Protocol,
  Upstream,
  UpstreamInput,
  Vendor,
} from '#legacy/features/admin/gateway/lib/api'
import type {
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

export const PROTOCOLS: Protocol[] = [
  'anthropic',
  'chat',
  'responses',
  'interactions',
]
export const KEY_HEADERS: KeyHeader[] = [
  'authorization',
  'api-key',
  'x-api-key',
  'x-goog-api-key',
]
/** Where the gateway fills in the upstream key when sending. */
export const KEY_PLACEHOLDER = '{api_key}'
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
 * Protocols each provider offers, the only ones the editor lets you pick. The
 * gateway itself accepts any pair; Generic covers unlisted providers and
 * compatible proxies, so it allows every protocol.
 */
export const VENDOR_PROTOCOLS: Record<Vendor, Protocol[]> = {
  generic: PROTOCOLS,
  anthropic: ['anthropic'],
  openai: ['chat', 'responses'],
  deepseek: ['anthropic', 'chat', 'responses'],
  ark: ['anthropic', 'chat', 'responses'],
  byteplus: ['anthropic', 'chat', 'responses'],
}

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

/** Each provider's own API address; Generic has none. */
const DEFAULT_BASE_URLS: Partial<Record<Vendor, string>> = {
  anthropic: 'https://api.anthropic.com',
  openai: 'https://api.openai.com/v1',
  deepseek: 'https://api.deepseek.com',
  ark: 'https://ark.cn-beijing.volces.com/api/v3',
  byteplus: 'https://ark.ap-southeast.bytepluses.com/api/v3',
}

/**
 * Protocols `vendor` offers. A provider id this Studio doesn't know yet (from
 * a newer gateway) is treated like Generic.
 */
function vendorProtocols(vendor: Vendor): Protocol[] {
  const known: Partial<Record<string, Protocol[]>> = VENDOR_PROTOCOLS
  return known[vendor] ?? PROTOCOLS
}

export function supportsProtocol(vendor: Vendor, protocol: Protocol): boolean {
  return vendorProtocols(vendor).includes(protocol)
}

/**
 * The protocol to use after switching to `vendor`: `current` when the vendor
 * offers it, else Chat Completions, else the vendor's first protocol.
 */
export function protocolFor(vendor: Vendor, current: Protocol): Protocol {
  if (supportsProtocol(vendor, current)) return current
  if (supportsProtocol(vendor, 'chat')) return 'chat'
  return vendorProtocols(vendor)[0]
}

/**
 * The base URL the editor fills in for `vendor` and `protocol`; empty for
 * Generic and for a provider id this Studio doesn't know, except with
 * Interactions, which only Google serves.
 */
export function defaultBaseUrl(vendor: Vendor, protocol: Protocol): string {
  if (protocol === 'interactions') {
    return 'https://generativelanguage.googleapis.com'
  }
  // DeepSeek serves Anthropic Messages under a path of its own.
  if (vendor === 'deepseek' && protocol === 'anthropic') {
    return 'https://api.deepseek.com/anthropic'
  }
  if (ARK_VENDORS.includes(vendor) && protocol === 'anthropic') {
    return DEFAULT_BASE_URLS[vendor]!.replace('/api/v3', '/api/compatible')
  }
  const known: Partial<Record<string, string>> = DEFAULT_BASE_URLS
  return known[vendor] ?? ''
}

/** The key header the editor picks for `protocol`, as the gateway defaults it. */
export function defaultKeyHeader(protocol: Protocol): KeyHeader {
  return protocol === 'interactions' ? 'x-goog-api-key' : 'authorization'
}

/** True when the base URL is the default for the upstream's provider and protocol. */
export function usesDefaultBaseUrl(
  upstream: Pick<UpstreamInput, 'base_url' | 'vendor' | 'protocol'>,
): boolean {
  return (
    upstream.base_url.trim().replace(/\/+$/, '') ===
    defaultBaseUrl(upstream.vendor, upstream.protocol)
  )
}

/**
 * The base URL after switching the upstream to `vendor` and `protocol`: the
 * new default while the URL is empty or still the previous default, so a URL
 * the admin typed is never replaced.
 */
export function baseUrlAfterSwitch(
  upstream: Pick<UpstreamInput, 'base_url' | 'vendor' | 'protocol'>,
  vendor: Vendor,
  protocol: Protocol,
): string {
  return !upstream.base_url.trim() || usesDefaultBaseUrl(upstream)
    ? defaultBaseUrl(vendor, protocol)
    : upstream.base_url
}

/** Client endpoint each protocol serves on the gateway. */
export const PROTOCOL_PATHS: Record<Protocol, string> = {
  anthropic: '/v1/messages',
  chat: '/v1/chat/completions',
  responses: '/v1/responses',
  interactions: '/v1/interactions',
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

/** Splits off the query and the path's trailing slashes, as the gateway stores it. */
function splitBaseUrl(value: string): [base: string, query: string] {
  const [base, ...query] = value.trim().split('?')
  return [base.replace(/\/+$/, ''), query.length ? '?' + query.join('?') : '']
}

/** Upstream URL joining: OpenAI paths omit /v1; Anthropic and Interactions paths retain it. */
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
  const keepsVersion = protocol === 'anthropic' || protocol === 'interactions'
  return base + (keepsVersion ? path : path.replace(/^\/v1(?=\/)/, '')) + query
}

/** A likely URL mistake that the editor can fix without replacing a custom host. */
export function baseUrlCorrection(
  upstream: Pick<
    UpstreamInput,
    'base_url' | 'vendor' | 'protocol' | 'append_endpoint_path'
  >,
):
  | {
      reason: 'anthropicVersion' | 'interactionsVersion' | 'missingPath'
      url: string
    }
  | undefined {
  if (!upstream.append_endpoint_path || !isValidBaseUrl(upstream.base_url))
    return undefined
  const [base, query] = splitBaseUrl(upstream.base_url)
  const path = new URL(base).pathname.replace(/\/+$/, '')
  if (upstream.protocol === 'anthropic' && path.endsWith('/v1')) {
    return { reason: 'anthropicVersion', url: base.slice(0, -3) + query }
  }
  if (upstream.protocol === 'interactions' && /\/v1(beta)?$/.test(path)) {
    return {
      reason: 'interactionsVersion',
      url: base.replace(/\/v1(beta)?$/, '') + query,
    }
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

/** Matches the backend's normalization when deciding whether stored secrets survive. */
export function baseUrlChanged(
  input: Pick<UpstreamInput, 'base_url'>,
  stored?: Pick<Upstream, 'base_url'>,
): boolean {
  const normalize = (url: string) => url.trim().replace(/\/+$/, '')
  return Boolean(
    stored && normalize(input.base_url) !== normalize(stored.base_url),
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
  // Only an upstream saved through the API can hold such a pair. The values
  // are ids; the message nests their labels.
  if (!supportsProtocol(input.vendor, input.protocol)) {
    collect(errors, 'protocol', {
      key: 'validation.protocolUnsupported',
      values: { vendor: input.vendor, protocol: input.protocol },
    })
  }
  collect(
    errors,
    'base_url',
    checkRequired(input.base_url) ??
      (isValidBaseUrl(input.base_url)
        ? undefined
        : {
            key: misplacedPlaceholder(input.base_url)
              ? 'validation.baseUrlPlaceholder'
              : 'validation.baseUrl',
          }),
  )
  const correction = baseUrlCorrection(input)?.reason
  if (correction === 'anthropicVersion') {
    collect(errors, 'base_url', {
      key: 'validation.anthropicBaseUrl',
    })
  } else if (correction === 'interactionsVersion') {
    collect(errors, 'base_url', {
      key: 'validation.interactionsBaseUrl',
    })
  }
  const apiKey = input.api_key.trim()
  if (apiKey.startsWith('sk-ant-oat')) {
    collect(errors, 'api_key', { key: 'validation.subscriptionKey' })
  }
  // A new address drops the stored API key and header values.
  const addressChanged = baseUrlChanged(input, stored)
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
