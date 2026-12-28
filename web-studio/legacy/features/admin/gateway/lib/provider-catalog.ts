import catalog from '../../../../../../docs/images/providers/providers.v1.json'

import type {
  KeyHeader,
  Protocol,
  Upstream,
  UpstreamInput,
  Vendor,
} from '#legacy/features/admin/gateway/lib/api'
import {
  PROTOCOLS,
  UPSTREAM_DEFAULTS,
  sameBaseUrl,
  upstreamUrl,
} from '#legacy/features/admin/gateway/lib/upstream-schema'

/** Fields are described in docs/images/providers/README.md. */
type LocalizedName = { en: string; zh: string }

export type ProviderEndpoint = {
  base_url: string
  models_url: string | null
  key_header?: KeyHeader
}

export type ProviderPlan = {
  id: string
  name: LocalizedName
  coding_plan: boolean
  docs_url?: string
  api_key_url?: string
  /** The first one is the default. */
  protocols: Partial<Record<Protocol, ProviderEndpoint>>
}

export type Provider = {
  id: string
  region: 'cn' | 'intl'
  name: LocalizedName
  docs_url: string
  api_key_url: string
  icon: string
  icon_dark?: string
  vendor: Vendor
  plans: ProviderPlan[]
}

/** A provider and plan from the catalog; undefined stands for a custom endpoint. */
export type Preset = { provider: Provider; plan: ProviderPlan }

/** The docs catalog, bundled at build time; array order is display order. */
export const PROVIDERS = catalog.providers as Provider[]

const ICONS = import.meta.glob<string>(
  '../../../../../../docs/images/providers/icons/*.svg',
  { eager: true, query: '?url', import: 'default' },
)

export function providerIconUrl(file: string): string {
  return ICONS[`../../../../../../docs/images/providers/icons/${file}`]
}

const isChinese = (language?: string) => Boolean(language?.startsWith('zh'))

export function localizedName(name: LocalizedName, language?: string): string {
  return isChinese(language) ? name.zh : name.en
}

/** Name offered for a new upstream; the default plan goes without saying. */
export function presetName(
  preset: Preset | undefined,
  language?: string,
): string {
  if (!preset) return ''
  const { provider, plan } = preset
  const name = localizedName(provider.name, language)
  return plan === provider.plans[0]
    ? name
    : `${name} ${localizedName(plan.name, language)}`
}

/** The page where the preset's API key comes from. */
export function presetKeyPage(preset?: Preset): string | undefined {
  return preset?.plan.api_key_url ?? preset?.provider.api_key_url
}

/** Both regions in catalog order, the one nearer to the reader first. */
export function providerGroups(
  language?: string,
): { region: Provider['region']; providers: Provider[] }[] {
  const regions = isChinese(language)
    ? (['cn', 'intl'] as const)
    : (['intl', 'cn'] as const)
  return regions.map((region) => ({
    region,
    providers: PROVIDERS.filter((provider) => provider.region === region),
  }))
}

/** Protocols the preset's plan serves; a custom endpoint may speak any. */
export function presetProtocols(preset?: Preset): Protocol[] {
  return preset
    ? PROTOCOLS.filter((protocol) => preset.plan.protocols[protocol])
    : PROTOCOLS
}

/**
 * The preset an upstream was made from, found by its base URL. Plans that
 * share an address are told apart by the coding_plan flag, else the first wins.
 */
export function findPreset(
  upstream: Pick<UpstreamInput, 'base_url' | 'protocol' | 'coding_plan'>,
): Preset | undefined {
  const matches = PROVIDERS.flatMap((provider) =>
    provider.plans
      .filter((plan) => {
        const endpoint = plan.protocols[upstream.protocol]
        return endpoint && sameBaseUrl(endpoint.base_url, upstream.base_url)
      })
      .map((plan) => ({ provider, plan })),
  )
  return (
    matches.find(({ plan }) => plan.coding_plan === upstream.coding_plan) ??
    matches.at(0)
  )
}

/** The model list the gateway asks when models_url is unset. */
export function derivedModelsUrl(baseUrl: string, protocol: Protocol): string {
  return upstreamUrl(baseUrl, protocol, '/v1/models')
}

/**
 * What the preset puts in models_url: null while the list is where the gateway
 * looks anyway, since only then does it also ask for Anthropic's full page.
 */
export function presetModelsUrl(
  preset: Preset | undefined,
  protocol: Protocol,
): string | null {
  const endpoint = preset?.plan.protocols[protocol]
  if (!endpoint?.models_url) return null
  return endpoint.models_url === derivedModelsUrl(endpoint.base_url, protocol)
    ? null
    : endpoint.models_url
}

type Address = Pick<UpstreamInput, 'base_url' | 'models_url'>

/**
 * The address fields after base_url becomes `baseUrl`. models_url receives the
 * same key, so it never outlives the base URL it was set for: a new base URL
 * brings the saved upstream's or the preset's list, or none.
 */
export function withBaseUrl(
  draft: Address,
  baseUrl: string,
  protocol: Protocol,
  preset?: Preset,
  stored?: Upstream,
): Address {
  let modelsUrl = draft.models_url ?? null
  if (!sameBaseUrl(baseUrl, draft.base_url)) {
    const endpoint = preset?.plan.protocols[protocol]
    modelsUrl =
      stored && sameBaseUrl(baseUrl, stored.base_url)
        ? (stored.models_url ?? null)
        : endpoint && sameBaseUrl(baseUrl, endpoint.base_url)
          ? presetModelsUrl(preset, protocol)
          : null
  }
  return { base_url: baseUrl, models_url: modelsUrl }
}

/** The protocol a new choice starts with: the plan's first, or Chat Completions. */
function defaultProtocol(preset?: Preset): Protocol {
  const [first] = preset
    ? (Object.keys(preset.plan.protocols) as Protocol[])
    : [UPSTREAM_DEFAULTS.protocol]
  return first
}

/** The protocol after a switch: one the admin picked stays if `next` serves it. */
function protocolAfterSwitch(
  current: Protocol,
  previous?: Preset,
  next?: Preset,
): Protocol {
  return current !== defaultProtocol(previous) &&
    presetProtocols(next).includes(current)
    ? current
    : defaultProtocol(next)
}

/** How the preset expects the key; a custom endpoint starts with Bearer. */
function presetKeyHeader(
  preset: Preset | undefined,
  protocol: Protocol,
): KeyHeader {
  return (
    preset?.plan.protocols[protocol]?.key_header ?? UPSTREAM_DEFAULTS.key_header
  )
}

/**
 * The protocol and address fields after a switch. The base URL is replaced only
 * while it is empty or still `previous`'s, so one the admin typed stays.
 */
function switchEndpoint(
  draft: UpstreamInput,
  previous: Preset | undefined,
  next: Preset | undefined,
  protocol: Protocol,
  stored?: Upstream,
): Partial<UpstreamInput> {
  const before = previous?.plan.protocols[draft.protocol]
  const after = next?.plan.protocols[protocol]
  if (
    draft.base_url.trim() &&
    !(before && sameBaseUrl(before.base_url, draft.base_url))
  )
    return { protocol }
  return {
    protocol,
    ...withBaseUrl(draft, after?.base_url ?? '', protocol, next, stored),
    // Catalog addresses are bases, never complete request URLs.
    ...(after ? { append_endpoint_path: true } : {}),
  }
}

/** The fields to set when the admin picks another provider, plan, or Custom. */
export function switchPreset(
  draft: UpstreamInput,
  previous: Preset | undefined,
  next: Preset | undefined,
  stored?: Upstream,
): Partial<UpstreamInput> {
  const protocol = protocolAfterSwitch(draft.protocol, previous, next)
  return {
    // Beside a base URL that stays, the list may still be the old provider's.
    models_url: null,
    ...switchEndpoint(draft, previous, next, protocol, stored),
    vendor: next?.provider.vendor ?? UPSTREAM_DEFAULTS.vendor,
    key_header: presetKeyHeader(next, protocol),
    coding_plan: next?.plan.coding_plan ?? false,
    // Consent covers one plan's terms, so the admin gives it again.
    allow_coding_plan: false,
  }
}

/** The fields to set when the admin picks another protocol of `preset`. */
export function switchProtocol(
  draft: UpstreamInput,
  preset: Preset | undefined,
  protocol: Protocol,
  stored?: Upstream,
): Partial<UpstreamInput> {
  return {
    ...switchEndpoint(draft, preset, preset, protocol, stored),
    ...(draft.key_header === presetKeyHeader(preset, draft.protocol)
      ? { key_header: presetKeyHeader(preset, protocol) }
      : {}),
  }
}
