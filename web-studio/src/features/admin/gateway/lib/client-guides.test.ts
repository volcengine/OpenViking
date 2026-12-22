import { describe, expect, it } from 'vitest'

import type { Upstream } from '#/features/admin/gateway/lib/api'
import {
  CLIENT_IDS,
  clientSnippets,
  defaultProtocol,
  gatewayDocsUrl,
  protocolChoices,
  servingUpstreams,
  shellQuote,
} from '#/features/admin/gateway/lib/client-guides'

const base = 'https://ov.example.com/gateway/'

function code(client: Parameters<typeof clientSnippets>[0], id: string) {
  const snippet = clientSnippets(client, { baseUrl: base }).find(
    (item) => item.id === id,
  )
  if (!snippet) throw new Error(`missing ${client}/${id}`)
  return snippet.code
}

describe('clientSnippets', () => {
  it('builds snippets for every client with placeholders by default', () => {
    for (const client of CLIENT_IDS) {
      const snippets = clientSnippets(client, { baseUrl: base })
      expect(snippets.length).toBeGreaterThan(0)
      const text = snippets.map((snippet) => snippet.code).join('\n')
      expect(text).not.toContain('example.com//')
      expect(text).toContain('<gateway-key>')
    }
  })

  it('points Claude Code at the bare gateway address with a quoted placeholder', () => {
    expect(code('claude-code', 'env')).toBe(
      [
        'export ANTHROPIC_BASE_URL=https://ov.example.com/gateway',
        "export ANTHROPIC_AUTH_TOKEN='<gateway-key>'",
        'export CLAUDE_CODE_GATEWAY_HINT_HEADERS=1',
      ].join('\n'),
    )
  })

  it('sets the Codex provider and model at the TOML root', () => {
    const config = code('codex', 'config')
    const table = config.indexOf('[model_providers.openviking]')
    expect(config.indexOf('model_provider = "openviking"')).toBeLessThan(table)
    expect(config.indexOf('model = "<model>"')).toBeLessThan(table)
    expect(config).toContain('base_url = "https://ov.example.com/gateway/v1"')
    expect(config).toContain('wire_api = "responses"')
    expect(config).toContain('env_key = "OPENVIKING_GATEWAY_KEY"')
  })

  it('fills in a real key and model', () => {
    const snippets = clientSnippets('codex', {
      baseUrl: base,
      key: 'ovgw_abc',
      model: 'gpt-5',
    })
    const text = snippets.map((snippet) => snippet.code).join('\n')
    expect(text).toContain('model = "gpt-5"')
    expect(text).toContain('export OPENVIKING_GATEWAY_KEY=ovgw_abc')
    expect(text).not.toContain('<')
  })

  it('emits valid JSON for JSON configs', () => {
    for (const client of CLIENT_IDS) {
      for (const snippet of clientSnippets(client, { baseUrl: base })) {
        if (snippet.language === 'json') {
          expect(() => JSON.parse(snippet.code)).not.toThrow()
        }
      }
    }
    expect(JSON.parse(code('opencode', 'config'))).toMatchObject({
      provider: {
        openviking: {
          options: {
            baseURL: 'https://ov.example.com/gateway/v1',
            apiKey: '{env:OPENVIKING_GATEWAY_KEY}',
          },
          models: { '<model>': {} },
        },
      },
    })
    expect(JSON.parse(code('open-webui', 'headers'))).toEqual({
      'X-OpenViking-Session': '{{CHAT_ID}}',
      'X-OpenViking-Task': '{{TASK}}',
    })
  })

  it('sends the session header from chat clients', () => {
    expect(code('chat', 'curl')).toContain(
      "-H 'X-OpenViking-Session: <conversation-id>'",
    )
    expect(code('chat', 'python')).toContain(
      'base_url="https://ov.example.com/gateway/v1"',
    )
  })

  it('reads the pi key from the environment and follows the picked protocol', () => {
    const config = (protocol?: 'chat' | 'responses' | 'anthropic') =>
      JSON.parse(
        clientSnippets('pi', { baseUrl: base, protocol }).find(
          (item) => item.id === 'config',
        )!.code,
      ).providers.openviking
    expect(config()).toMatchObject({
      baseUrl: 'https://ov.example.com/gateway/v1',
      apiKey: '$OPENVIKING_GATEWAY_KEY',
      api: 'openai-completions',
    })
    expect(config('responses')).toMatchObject({
      baseUrl: 'https://ov.example.com/gateway/v1',
      api: 'openai-responses',
    })
    expect(config('anthropic')).toMatchObject({
      baseUrl: 'https://ov.example.com/gateway',
      api: 'anthropic-messages',
    })
  })

  it('declares a DSH provider per protocol', () => {
    const config = (protocol: 'chat' | 'anthropic') =>
      clientSnippets('dsh', { baseUrl: base, protocol }).find(
        (item) => item.id === 'config',
      )!.code
    expect(config('chat')).toBe(
      [
        '- id: llm-pi-ai',
        '  config:',
        '    providers:',
        '      openviking:',
        '        api: openai-completions',
        '        baseURL: "https://ov.example.com/gateway/v1"',
        '        apiKeyEnv: OPENVIKING_GATEWAY_KEY',
        '        models:',
        '          - id: "<model>"',
      ].join('\n'),
    )
    expect(config('anthropic')).toContain('api: anthropic-messages')
    expect(config('anthropic')).toContain(
      'baseURL: "https://ov.example.com/gateway"\n',
    )
  })

  it('picks the OpenCode SDK package by protocol, always under /v1', () => {
    const provider = (protocol: 'chat' | 'responses' | 'anthropic') =>
      JSON.parse(
        clientSnippets('opencode', { baseUrl: base, protocol }).find(
          (item) => item.id === 'config',
        )!.code,
      ).provider.openviking
    expect(provider('chat').npm).toBe('@ai-sdk/openai-compatible')
    expect(provider('responses').npm).toBe('@ai-sdk/openai')
    expect(provider('anthropic')).toMatchObject({
      npm: '@ai-sdk/anthropic',
      options: { baseURL: 'https://ov.example.com/gateway/v1' },
    })
  })

  it('maps Ark-addressed clients to the native paths', () => {
    expect(code('ark', 'endpoints')).toContain(
      'https://ov.example.com/gateway/api/v3',
    )
    expect(code('ark', 'endpoints')).toContain(
      'https://ov.example.com/gateway/api/compatible',
    )
  })

  it('gives the Vercel AI SDK the API version Google SDKs add themselves', () => {
    expect(code('gemini', 'python')).toContain(
      '"base_url": "https://ov.example.com/gateway"}',
    )
    expect(code('gemini', 'aiSdk')).toContain(
      'baseURL: "https://ov.example.com/gateway/v1beta"',
    )
  })
})

it('quotes shell values only when needed', () => {
  expect(shellQuote('ovgw_Ab-3.x')).toBe('ovgw_Ab-3.x')
  expect(shellQuote('<gateway-key>')).toBe("'<gateway-key>'")
  expect(shellQuote("it's")).toBe(`'it'"'"'s'`)
})

it('links the docs in the UI language', () => {
  expect(gatewayDocsUrl('claudeCode', 'en')).toBe(
    'https://docs.openviking.ai/en/gateway/03-connect-clients#claude-code',
  )
  // Headings carry the same explicit id in every language.
  expect(gatewayDocsUrl('cacheHitRate', 'zh-CN')).toBe(
    'https://docs.openviking.ai/zh/gateway/12-troubleshooting#the-first-call-cache-hit-rate-dropped',
  )
  expect(gatewayDocsUrl('cacheHitRate')).toBe(
    'https://docs.openviking.ai/en/gateway/12-troubleshooting#the-first-call-cache-hit-rate-dropped',
  )
  // The entry and deployment pages keep their guides/ paths.
  expect(gatewayDocsUrl('enableGateway', 'zh')).toBe(
    'https://docs.openviking.ai/zh/guides/22-gateway-operations#enable-it-in-the-server',
  )
})

describe('protocols', () => {
  const upstream = (protocol: Upstream['protocol'], enabled = true): Upstream =>
    ({ name: protocol, protocol, enabled }) as Upstream

  it('offers a choice only to clients set up per protocol', () => {
    expect(protocolChoices('pi')).toEqual(['chat', 'anthropic', 'responses'])
    expect(protocolChoices('ark')).toEqual([])
    expect(protocolChoices('claude-code')).toEqual([])
  })

  it('defaults to a protocol an enabled upstream speaks', () => {
    expect(defaultProtocol('pi')).toBe('chat')
    expect(
      defaultProtocol('pi', [upstream('chat', false), upstream('anthropic')]),
    ).toBe('anthropic')
  })

  it('narrows serving upstreams to the picked protocol', () => {
    const upstreams = [upstream('anthropic'), upstream('responses')]
    expect(servingUpstreams('dsh', upstreams)).toHaveLength(2)
    expect(servingUpstreams('dsh', upstreams, 'chat')).toHaveLength(0)
    expect(servingUpstreams('dsh', upstreams, 'anthropic')).toHaveLength(1)
    // Ark reaches every protocol with one setup, whatever is picked.
    expect(servingUpstreams('ark', upstreams, 'chat')).toHaveLength(2)
  })
})
