import { describe, expect, it } from 'vitest'
import urlVectors from '../../../../../../tests/fixtures/gateway_upstream_urls.json'

import type {
  Protocol,
  Upstream,
  UpstreamInput,
  Vendor,
} from '#/features/admin/gateway/lib/api'
import {
  PROTOCOLS,
  UPSTREAM_DEFAULTS,
  VENDORS,
  VENDOR_PROTOCOLS,
  baseUrlAfterSwitch,
  baseUrlChanged,
  baseUrlCorrection,
  defaultBaseUrl,
  endpointPreview,
  isValidBaseUrl,
  mayShadow,
  protocolFor,
  reorderPriorities,
  replayReasoningSetting,
  replaysReasoning,
  routingOrder,
  servedModels,
  supportsProtocol,
  toUpstreamInput,
  upstreamUrl,
  usesDefaultBaseUrl,
  validateUpstream,
} from '#/features/admin/gateway/lib/upstream-schema'

const stored: Upstream = {
  ...UPSTREAM_DEFAULTS,
  id: 'u1',
  revision: 4,
  name: 'OpenAI',
  base_url: 'https://api.openai.com/v1',
  models: ['gpt-5'],
  aliases: { fast: 'gpt-5-mini' },
  enabled: false,
  priority: 0,
  has_api_key: true,
  header_names: ['OpenAI-Organization'],
}

const input = (patch: Partial<UpstreamInput> = {}): UpstreamInput => ({
  ...UPSTREAM_DEFAULTS,
  name: 'Chat',
  base_url: 'https://api.example.com/v1',
  api_key: 'sk-test',
  ...patch,
})

describe('toUpstreamInput', () => {
  it('drops display-only fields and never resends secrets', () => {
    const body = toUpstreamInput(stored)
    for (const field of [
      'id',
      'revision',
      'has_api_key',
      'header_names',
      'priority',
    ]) {
      expect(body).not.toHaveProperty(field)
    }
    expect(body.api_key).toBe('')
    expect(body.headers).toEqual({ 'OpenAI-Organization': '' })
    expect(body).toMatchObject({
      enabled: false,
      models: ['gpt-5'],
    })
    expect(Object.keys(body).sort()).toEqual(
      Object.keys(UPSTREAM_DEFAULTS).sort(),
    )
  })
})

const row = (id: string, patch: Partial<Upstream> = {}): Upstream => ({
  ...stored,
  id,
  enabled: true,
  ...patch,
})

describe('routing order', () => {
  it('sorts descending priority, then id, without changing the list', () => {
    const list = [
      row('a'),
      row('Z'),
      row('aa'),
      row('disabled', { priority: 4, enabled: false }),
      row('last', { priority: -1 }),
    ]
    const original = [...list]
    expect(routingOrder(list).map((upstream) => upstream.id)).toEqual([
      'disabled',
      'Z',
      'a',
      'aa',
      'last',
    ])
    expect(list).toEqual(original)
  })

  it('renumbers the whole list on a move and returns only changed rows', () => {
    const list = [
      row('a', { priority: 20 }),
      row('b', { enabled: false }),
      row('c'),
    ]
    expect(reorderPriorities(list, 0, 2)).toEqual([
      { ...list[1], priority: 3 },
      { ...list[2], priority: 2 },
      { ...list[0], priority: 1 },
    ])
    expect(reorderPriorities(list, 0, 0)).toEqual([])
    expect(reorderPriorities(list, 2, 3)).toEqual([])
  })
})

describe('mayShadow', () => {
  const all = row('all', { models: [] })
  const specific = row('specific')
  it.each([
    ['a later peer', [all, specific], true],
    ['a disabled peer', [all, { ...specific, enabled: false }], false],
    ['another protocol', [all, { ...specific, protocol: 'anthropic' }], false],
    [
      'a peer after disabled and other-protocol rows',
      [
        all,
        row('disabled', { enabled: false }),
        row('other', { protocol: 'responses' }),
        specific,
      ],
      true,
    ],
  ] as const)('unrestricted row before %s', (_case, list, expected) => {
    expect(mayShadow(list, 0)).toBe(expected)
  })
})

it('lists models and alias names once', () => {
  expect(
    servedModels({ models: ['a', 'b'], aliases: { b: 'x', c: 'y' } }),
  ).toEqual(['a', 'b', 'c'])
})

describe('protocols per provider', () => {
  it('offers every protocol for Generic, all but Interactions for DeepSeek and both Arks, and at least one everywhere', () => {
    expect(VENDOR_PROTOCOLS.generic).toEqual(PROTOCOLS)
    for (const vendor of ['deepseek', 'ark', 'byteplus'] as const) {
      expect(VENDOR_PROTOCOLS[vendor], vendor).toEqual(
        PROTOCOLS.filter((protocol) => protocol !== 'interactions'),
      )
    }
    for (const vendor of VENDORS) {
      expect(VENDOR_PROTOCOLS[vendor].length, vendor).toBeGreaterThan(0)
    }
  })

  it.each([
    ['anthropic', 'anthropic', true],
    ['anthropic', 'chat', false],
    ['openai', 'anthropic', false],
    ['openai', 'responses', true],
    ['deepseek', 'anthropic', true],
    ['deepseek', 'responses', true],
  ] as const)('%s offers %s: %s', (vendor, protocol, offered) => {
    expect(supportsProtocol(vendor, protocol)).toBe(offered)
  })

  it.each([
    ['openai', 'responses', 'responses'],
    ['openai', 'anthropic', 'chat'],
    ['openai', 'interactions', 'chat'],
    ['anthropic', 'chat', 'anthropic'],
    ['anthropic', 'responses', 'anthropic'],
    ['deepseek', 'responses', 'responses'],
    ['generic', 'anthropic', 'anthropic'],
  ] as const)('switching to %s from %s picks %s', (vendor, current, next) => {
    expect(protocolFor(vendor, current)).toBe(next)
  })

  it('treats a provider id it does not know like Generic', () => {
    const vendor = 'newcomer' as Vendor
    for (const protocol of PROTOCOLS) {
      expect(supportsProtocol(vendor, protocol), protocol).toBe(true)
      expect(protocolFor(vendor, protocol)).toBe(protocol)
    }
  })
})

describe('default base URLs', () => {
  it.each([
    ['generic', 'chat', ''],
    ['generic', 'interactions', 'https://generativelanguage.googleapis.com'],
    ['anthropic', 'anthropic', 'https://api.anthropic.com'],
    ['openai', 'responses', 'https://api.openai.com/v1'],
    ['deepseek', 'chat', 'https://api.deepseek.com'],
    ['deepseek', 'responses', 'https://api.deepseek.com'],
    ['deepseek', 'anthropic', 'https://api.deepseek.com/anthropic'],
    ['ark', 'anthropic', 'https://ark.cn-beijing.volces.com/api/compatible'],
    ['byteplus', 'responses', 'https://ark.ap-southeast.bytepluses.com/api/v3'],
    ['newcomer', 'chat', ''],
  ] as const)('%s + %s → %s', (vendor, protocol, url) => {
    expect(defaultBaseUrl(vendor as Vendor, protocol)).toBe(url)
  })

  it('recognizes the default with or without a trailing slash', () => {
    const openai = { vendor: 'openai', protocol: 'chat' } as const
    expect(
      usesDefaultBaseUrl({ ...openai, base_url: 'https://api.openai.com/v1/' }),
    ).toBe(true)
    expect(
      usesDefaultBaseUrl({ ...openai, base_url: 'https://llm.example.com' }),
    ).toBe(false)
    expect(
      usesDefaultBaseUrl({ ...openai, base_url: '', vendor: 'generic' }),
    ).toBe(true)
  })

  it('fills the new default only over an empty or default URL', () => {
    const generic = { vendor: 'generic', protocol: 'chat' } as const
    expect(
      baseUrlAfterSwitch({ ...generic, base_url: '' }, 'openai', 'chat'),
    ).toBe('https://api.openai.com/v1')
    const deepseek = {
      vendor: 'deepseek',
      protocol: 'chat',
      base_url: 'https://api.deepseek.com',
    } as const
    expect(baseUrlAfterSwitch(deepseek, 'deepseek', 'anthropic')).toBe(
      'https://api.deepseek.com/anthropic',
    )
    expect(baseUrlAfterSwitch(deepseek, 'generic', 'chat')).toBe('')
    const custom = { ...deepseek, base_url: 'https://proxy.example.com' }
    expect(baseUrlAfterSwitch(custom, 'byteplus', 'chat')).toBe(
      'https://proxy.example.com',
    )
  })
})

describe('base URLs', () => {
  it.each([
    ['https://api.openai.com/v1', true],
    ['http://10.0.0.5:8000', true],
    ['ftp://example.com', false],
    ['https://user:pass@example.com', false],
    ['https://example.com/?a=1', true],
    ['https://example.com/{api_key}/v1?key={api_key}', true],
    ['https://example.com/v1?key={token}', false],
    ['https://{api_key}.example.com/v1', false],
    ['https://example.com/#top', false],
    ['example.com', false],
  ])('%s → %s', (url, valid) => {
    expect(isValidBaseUrl(url)).toBe(valid)
  })

  // The browser never sends a client query or version and never routes other
  // paths.
  it.each(
    urlVectors.filter(
      (vector) =>
        !('query' in vector || 'version' in vector || 'error' in vector),
    ),
  )(
    'joins the shared URL vector: $name',
    ({ base_url, protocol, path, expected, ...vector }) => {
      const append =
        'append_endpoint_path' in vector ? vector.append_endpoint_path : true
      expect(upstreamUrl(base_url, protocol as Protocol, path, append)).toBe(
        expected,
      )
    },
  )

  it('names the placeholder rule when the URL breaks it', () => {
    expect(
      validateUpstream(input({ base_url: 'https://example.com/v1?k={key}' }))
        .base_url?.key,
    ).toBe('validation.baseUrlPlaceholder')
  })

  it.each([
    ['anthropic', '/v1/messages'],
    ['chat', '/v1/chat/completions'],
    ['responses', '/v1/responses'],
    ['interactions', '/v1/interactions'],
  ] as const)('can use the exact URL for %s', (protocol, path) => {
    expect(
      upstreamUrl(
        'https://api.example.com/custom/endpoint/',
        protocol,
        path,
        false,
      ),
    ).toBe('https://api.example.com/custom/endpoint')
  })

  it('previews the protocol endpoint once the URL is valid', () => {
    expect(endpointPreview(input({ protocol: 'responses' }))).toBe(
      'https://api.example.com/v1/responses',
    )
    expect(
      endpointPreview(
        input({
          protocol: 'responses',
          base_url: 'https://api.example.com/custom/endpoint',
          append_endpoint_path: false,
        }),
      ),
    ).toBe('https://api.example.com/custom/endpoint')
    expect(endpointPreview(input({ base_url: 'api.example' }))).toBe('')
  })
})

describe('validateUpstream', () => {
  it('accepts a complete upstream', () => {
    expect(validateUpstream(input())).toEqual({})
  })

  it('needs a key for a new managed upstream but keeps a stored one', () => {
    expect(validateUpstream(input({ api_key: '' })).api_key?.key).toBe(
      'validation.apiKeyRequired',
    )
    expect(
      validateUpstream(
        input({ api_key: '', base_url: stored.base_url }),
        stored,
      ),
    ).toEqual({})
    // A new address drops the stored key, so a new one is required.
    expect(validateUpstream(input({ api_key: '' }), stored).api_key?.key).toBe(
      'validation.apiKeyRequired',
    )
    expect(
      validateUpstream(input({ api_key: '', auth_mode: 'passthrough' })),
    ).toEqual({})
    expect(
      validateUpstream(input({ api_key: 'sk-ant-oat01-x' })).api_key?.key,
    ).toBe('validation.subscriptionKey')
  })

  it('checks headers, aliases and context windows', () => {
    const header = (headers: Record<string, string>) =>
      validateUpstream(input({ headers, base_url: stored.base_url }), stored)
        .headers
    expect(header({ 'OpenAI-Organization': '' })).toBeUndefined()
    // Stored values are dropped with a new address.
    expect(
      validateUpstream(
        input({ headers: { 'OpenAI-Organization': '' } }),
        stored,
      ).headers?.key,
    ).toBe('validation.headerValue')
    expect(header({ 'X-New': '' })).toEqual({
      key: 'validation.headerValue',
      values: { name: 'X-New' },
    })
    expect(header({ Host: 'x' })?.key).toBe('validation.headerReserved')
    expect(header({ 'X-Bad': 'a\nb' })?.key).toBe('validation.headerInvalid')
    expect(
      validateUpstream(input({ aliases: { fast: ' ' } })).aliases?.key,
    ).toBe('validation.aliasTarget')
    expect(
      validateUpstream(input({ context_windows: { m: 512 } })).context_windows,
    ).toEqual({
      key: 'validation.contextWindow',
      values: { name: 'm', min: 1024 },
    })
  })

  it('rejects a protocol the provider does not offer', () => {
    expect(
      validateUpstream(input({ vendor: 'openai', protocol: 'anthropic' }))
        .protocol,
    ).toEqual({
      key: 'validation.protocolUnsupported',
      values: { vendor: 'openai', protocol: 'anthropic' },
    })
    expect(
      validateUpstream(
        input({
          vendor: 'deepseek',
          protocol: 'anthropic',
          base_url: 'https://api.deepseek.com/anthropic',
        }),
      ),
    ).toEqual({})
  })

  it('checks name, URL and numbers', () => {
    const errors = validateUpstream(
      input({
        name: '',
        base_url: 'not a url',
        cache_min_tokens: -1,
      }),
    )
    expect(Object.keys(errors).sort()).toEqual([
      'base_url',
      'cache_min_tokens',
      'name',
    ])
  })
})

describe('replaysReasoning', () => {
  it('follows the vendor until the upstream overrides it', () => {
    expect(
      replaysReasoning({ vendor: 'deepseek', replay_reasoning: null }),
    ).toBe(true)
    expect(replaysReasoning({ vendor: 'ark', replay_reasoning: null })).toBe(
      true,
    )
    expect(
      replaysReasoning({ vendor: 'byteplus', replay_reasoning: null }),
    ).toBe(true)
    expect(replaysReasoning({ vendor: 'openai', replay_reasoning: null })).toBe(
      false,
    )
    expect(
      replaysReasoning({ vendor: 'generic', replay_reasoning: true }),
    ).toBe(true)
    expect(
      replaysReasoning({ vendor: 'deepseek', replay_reasoning: false }),
    ).toBe(false)
  })

  it('stores null while the switch matches the vendor default', () => {
    expect(replayReasoningSetting('deepseek', true)).toBeNull()
    expect(replayReasoningSetting('deepseek', false)).toBe(false)
    expect(replayReasoningSetting('generic', false)).toBeNull()
    expect(replayReasoningSetting('generic', true)).toBe(true)
  })
})

describe('URL corrections and changed secrets', () => {
  it('preserves custom hosts when adding a provider path', () => {
    expect(
      baseUrlCorrection(
        input({ vendor: 'openai', base_url: 'https://proxy.example/' }),
      ),
    ).toEqual({ reason: 'missingPath', url: 'https://proxy.example/v1' })
    expect(
      baseUrlCorrection(
        input({ vendor: 'ark', base_url: 'https://ark.example' }),
      ),
    ).toEqual({ reason: 'missingPath', url: 'https://ark.example/api/v3' })
    expect(
      baseUrlCorrection(
        input({ vendor: 'generic', base_url: 'https://proxy.example' }),
      ),
    ).toBeUndefined()
  })
  it('rejects Anthropic bases with /v1 and suggests removing it', () => {
    const draft = input({
      protocol: 'anthropic',
      base_url: 'https://proxy.example/anthropic/v1/',
    })
    expect(baseUrlCorrection(draft)).toEqual({
      reason: 'anthropicVersion',
      url: 'https://proxy.example/anthropic',
    })
    expect(validateUpstream(draft).base_url?.key).toBe(
      'validation.anthropicBaseUrl',
    )
    const exact = { ...draft, append_endpoint_path: false }
    expect(baseUrlCorrection(exact)).toBeUndefined()
    expect(validateUpstream(exact)).toEqual({})
  })
  it.each(['v1', 'v1beta/'])(
    'rejects Interactions bases with /%s and suggests removing it',
    (version) => {
      const draft = input({
        protocol: 'interactions',
        base_url: `https://proxy.example/gemini/${version}?tenant=a`,
      })
      expect(baseUrlCorrection(draft)).toEqual({
        reason: 'interactionsVersion',
        url: 'https://proxy.example/gemini?tenant=a',
      })
      expect(validateUpstream(draft).base_url?.key).toBe(
        'validation.interactionsBaseUrl',
      )
      const exact = { ...draft, append_endpoint_path: false }
      expect(validateUpstream(exact)).toEqual({})
    },
  )
  it('recognizes address changes but ignores trailing slashes', () => {
    expect(baseUrlChanged({ base_url: stored.base_url + '/' }, stored)).toBe(
      false,
    )
    expect(baseUrlChanged({ base_url: 'https://other.example' }, stored)).toBe(
      true,
    )
  })
  it('reads redacted upstream details without header names', () => {
    expect(
      toUpstreamInput({ ...stored, header_names: undefined }).headers,
    ).toEqual({})
  })
})

describe('model prices', () => {
  it('accepts legacy upstreams without pricing and fills editor defaults', () => {
    const { prices: _prices, currency: _currency, ...legacy } = stored
    expect(toUpstreamInput(legacy)).toMatchObject({ prices: {}, currency: '' })
    expect(
      validateUpstream(input({ prices: undefined, currency: undefined })),
    ).toEqual({})
  })

  it('accepts zero rates and optional cache rates without changing them', () => {
    const prices = { model: { input: 0, output: 1.5, cache_read: null } }
    expect(validateUpstream(input({ prices, currency: 'credits' }))).toEqual({})
    expect(
      toUpstreamInput({ ...stored, prices, currency: 'CNY' }),
    ).toMatchObject({ prices, currency: 'CNY' })
  })

  it('rejects invalid rates and blank model names', () => {
    const errorFor = (prices: unknown) =>
      validateUpstream(input({ prices: prices as UpstreamInput['prices'] }))
        .prices?.key
    expect(errorFor({ model: { input: -1, output: 2 } })).toBe(
      'validation.priceValue',
    )
    expect(
      errorFor({ model: { input: 1, output: 2, cache_read: Infinity } }),
    ).toBe('validation.priceValue')
    expect(errorFor({ model: { input: 1 } })).toBe('validation.priceValue')
    expect(errorFor({ '  ': { input: 1, output: 2 } })).toBe(
      'validation.priceModel',
    )
  })
})
