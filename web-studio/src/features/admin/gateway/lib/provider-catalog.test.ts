import { expect, it } from 'vitest'

import type { Preset } from '#/features/admin/gateway/lib/provider-catalog'
import {
  PROVIDERS,
  findPreset,
  providerGroups,
  providerIconUrl,
  switchPreset,
  switchProtocol,
  withBaseUrl,
} from '#/features/admin/gateway/lib/provider-catalog'
import { UPSTREAM_DEFAULTS } from '#/features/admin/gateway/lib/upstream-schema'

function preset(providerId: string, planId?: string): Preset {
  const provider = PROVIDERS.find(({ id }) => id === providerId)!
  const plan = provider.plans.find(({ id }) => id === planId)
  return { provider, plan: plan ?? provider.plans[0] }
}

const BAILIAN_LIST = 'https://dashscope.aliyuncs.com/compatible-mode/v1/models'

it('bundles an icon for every provider and lists the near region first', () => {
  for (const { icon, icon_dark: dark } of PROVIDERS) {
    expect(providerIconUrl(icon)).toBeTruthy()
    if (dark) expect(providerIconUrl(dark)).toBeTruthy()
  }
  const first = (language: string) =>
    providerGroups(language).map(({ region, providers }) => [
      region,
      providers[0].id,
    ])
  expect(first('zh-CN')).toEqual([
    ['cn', 'volcengine-ark'],
    ['intl', 'byteplus-modelark'],
  ])
  expect(first('en').map(([region]) => region)).toEqual(['intl', 'cn'])
})

it('fills in plan and protocol addresses, and never consents to a coding plan', () => {
  const payg = preset('alibaba-bailian')
  let draft = {
    ...UPSTREAM_DEFAULTS,
    ...switchPreset(UPSTREAM_DEFAULTS, undefined, payg),
  }
  expect(draft).toMatchObject({
    protocol: 'chat',
    base_url: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    // The gateway finds this list itself.
    models_url: null,
    coding_plan: false,
  })
  draft = { ...draft, ...switchProtocol(draft, payg, 'anthropic') }
  expect(draft).toMatchObject({
    base_url: 'https://dashscope.aliyuncs.com/apps/anthropic',
    models_url: BAILIAN_LIST,
  })
  const coding = switchPreset(
    { ...draft, allow_coding_plan: true },
    payg,
    preset('alibaba-bailian', 'coding'),
  )
  expect(coding).toMatchObject({
    protocol: 'anthropic',
    base_url: 'https://coding.dashscope.aliyuncs.com/apps/anthropic',
    models_url: 'https://coding.dashscope.aliyuncs.com/v1/models',
    coding_plan: true,
    allow_coding_plan: false,
  })
})

it('starts with the first protocol of the plan', () => {
  const anthropic = preset('anthropic')
  const filled = switchPreset(UPSTREAM_DEFAULTS, undefined, anthropic)
  expect(filled).toMatchObject({
    vendor: 'anthropic',
    protocol: 'anthropic',
    base_url: 'https://api.anthropic.com',
  })
  expect(
    switchPreset(
      { ...UPSTREAM_DEFAULTS, ...filled },
      anthropic,
      preset('openai'),
    ),
  ).toMatchObject({ protocol: 'chat', base_url: 'https://api.openai.com/v1' })
})

it('uses the key header of the protocol', () => {
  const { provider, plan } = preset('openai')
  const chat = { ...plan.protocols.chat!, key_header: 'api-key' as const }
  const next = { provider, plan: { ...plan, protocols: { chat } } }
  expect(switchPreset(UPSTREAM_DEFAULTS, undefined, next).key_header).toBe(
    'api-key',
  )
})

it('keeps a typed base URL and drops a model list with the base URL it was for', () => {
  const kimi = preset('moonshot-cn')
  const proxied = {
    ...UPSTREAM_DEFAULTS,
    base_url: 'https://proxy.example.com/v1',
    models_url: 'https://proxy.example.com/models',
  }
  const switched = switchPreset(proxied, undefined, kimi)
  expect(switched).not.toHaveProperty('base_url')
  expect(switched).not.toHaveProperty('models_url')

  // A list typed for one provider never follows to the next one.
  const draft = {
    ...UPSTREAM_DEFAULTS,
    base_url: 'https://api.moonshot.cn/v1',
    models_url: 'https://api.moonshot.cn/custom/models',
  }
  expect(switchPreset(draft, kimi, preset('openai')).models_url).toBeNull()

  const stored = {
    ...draft,
    id: 'u1',
    revision: 1,
    priority: 0,
    has_api_key: true,
  }
  const edited = withBaseUrl(
    draft,
    'https://other.example.com',
    'chat',
    kimi,
    stored,
  )
  expect(edited.models_url).toBeNull()
  // Undoing the edit brings the saved list back.
  expect(
    withBaseUrl(edited, draft.base_url, 'chat', kimi, stored).models_url,
  ).toBe(draft.models_url)
})

it.each([
  ['https://ark.cn-beijing.volces.com/api/v3/', false, 'volcengine-ark/payg'],
  // Both plans share this address, so the flag decides.
  ['https://open.bigmodel.cn/api/anthropic', false, 'zhipu/payg'],
  ['https://open.bigmodel.cn/api/anthropic', true, 'zhipu/coding'],
  ['https://proxy.example.com/v1', false, undefined],
])('finds the preset of %s (coding plan: %s)', (base_url, coding_plan, id) => {
  const protocol = base_url.includes('anthropic') ? 'anthropic' : 'chat'
  const found = findPreset({ base_url, protocol, coding_plan })
  expect(found && `${found.provider.id}/${found.plan.id}`).toBe(id)
})
