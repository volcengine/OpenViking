import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

// Validates the provider catalog and its icons. Field reference: docs/images/providers/README.md
// Run from any directory: node docs/scripts/check-providers.mjs
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../images/providers')
const KEBAB = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
const ICON = /^[a-z0-9]+(?:-[a-z0-9]+)*\.svg$/
const REGIONS = ['cn', 'intl']
const VENDORS = ['generic', 'anthropic', 'openai', 'deepseek', 'ark', 'byteplus']
const PLANS = ['payg', 'coding', 'agent', 'token']
const KEY_HEADERS = ['authorization', 'x-api-key', 'api-key']
const SUFFIXES = { chat: '/chat/completions', responses: '/responses', anthropic: '/v1/messages' }
const FIRST = { cn: 'volcengine-ark', intl: 'byteplus-modelark' }

const errors = []
const fail = (where, message) => errors.push(`${where}: ${message}`)

function fields(value, where, required, optional = []) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    fail(where, 'expected an object')
    return false
  }
  for (const key of required) if (!(key in value)) fail(where, `missing field '${key}'`)
  for (const key of Object.keys(value)) {
    if (![...required, ...optional].includes(key)) fail(where, `unknown field '${key}'`)
  }
  return true
}

function oneOf(value, where, allowed) {
  if (value !== undefined && !allowed.includes(value)) {
    fail(where, `${JSON.stringify(value)} is not one of ${allowed.join(', ')}`)
  }
}

function names(value, where) {
  if (value === undefined || !fields(value, where, ['en', 'zh'])) return
  for (const [locale, text] of Object.entries(value)) {
    if (typeof text !== 'string' || !text.trim()) fail(`${where}.${locale}`, 'expected a non-empty string')
  }
}

function url(value, where, { api = false } = {}) {
  if (value === undefined) return
  if (typeof value !== 'string' || !URL.canParse(value)) return fail(where, `invalid URL ${JSON.stringify(value)}`)
  if (!value.startsWith('https://')) fail(where, `must use https: ${value}`)
  if (/[?#]/.test(value)) fail(where, `must not carry a query string or fragment: ${value}`)
  // Page links keep the slash their site needs; API URLs are joined with a path.
  if (api && value.endsWith('/')) fail(where, `must not end with a slash: ${value}`)
}

function icon(name, where) {
  if (name === undefined) return
  if (typeof name !== 'string' || !ICON.test(name)) return fail(where, `invalid icon file name ${JSON.stringify(name)}`)
  const file = path.join(root, 'icons', name)
  if (!fs.existsSync(file)) return fail(where, `icons/${name} does not exist`)
  const svg = fs.readFileSync(file, 'utf8')
  if (!/<svg[^>]*\sviewBox=/.test(svg)) fail(where, `icons/${name} is not an SVG with a viewBox`)
  // Browsers do not draw an <img> SVG without the namespace.
  if (!/<svg[^>]*\sxmlns="http:\/\/www\.w3\.org\/2000\/svg"/.test(svg)) fail(where, `icons/${name} has no SVG xmlns`)
  if (/<script|<foreignObject|<!ENTITY|javascript:|\son[a-z]+\s*=/i.test(svg)) fail(where, `icons/${name} contains active content`)
  if (/\b(?:href|src)\s*=\s*["']?(?!["'#])|url\(\s*["']?(?!["'#])|@import/i.test(svg)) {
    fail(where, `icons/${name} references an external resource`)
  }
}

function protocol(value, where, name) {
  if (!Object.hasOwn(SUFFIXES, name)) return fail(where, `unknown protocol (allowed: ${Object.keys(SUFFIXES).join(', ')})`)
  if (!fields(value, where, ['base_url', 'endpoint', 'models_url'], ['key_header'])) return
  url(value.base_url, `${where}.base_url`, { api: true })
  url(value.endpoint, `${where}.endpoint`, { api: true })
  if (value.models_url !== null) url(value.models_url, `${where}.models_url`, { api: true })
  oneOf(value.key_header, `${where}.key_header`, KEY_HEADERS)
  if (name === 'anthropic' && String(value.base_url).endsWith('/v1')) fail(`${where}.base_url`, 'must not include /v1')
  const expected = value.base_url + SUFFIXES[name]
  if (value.endpoint !== expected) fail(`${where}.endpoint`, `expected ${expected}, found ${value.endpoint}`)
}

function plan(value, where) {
  if (!fields(value, where, ['id', 'name', 'coding_plan', 'protocols'], ['docs_url', 'api_key_url'])) return
  oneOf(value.id, `${where}.id`, PLANS)
  names(value.name, `${where}.name`)
  if (typeof value.coding_plan !== 'boolean') fail(`${where}.coding_plan`, 'expected true or false')
  url(value.docs_url, `${where}.docs_url`)
  url(value.api_key_url, `${where}.api_key_url`)
  if (value.protocols === undefined || !fields(value.protocols, `${where}.protocols`, [], Object.keys(value.protocols ?? {}))) return
  const entries = Object.entries(value.protocols)
  if (!entries.length) fail(`${where}.protocols`, 'expected at least one protocol')
  for (const [name, item] of entries) protocol(item, `${where}.protocols.${name}`, name)
}

function unique(items, where) {
  const seen = new Set()
  for (const id of items.map((item) => item?.id)) {
    if (id !== undefined && seen.has(id)) fail(where, `duplicate id '${id}'`)
    seen.add(id)
  }
}

function provider(value, where) {
  const required = ['id', 'family', 'region', 'name', 'website', 'docs_url', 'api_key_url', 'icon', 'vendor', 'plans']
  if (!fields(value, where, required, ['icon_dark'])) return
  for (const key of ['id', 'family']) {
    if (value[key] !== undefined && (typeof value[key] !== 'string' || !KEBAB.test(value[key]))) fail(`${where}.${key}`, `${JSON.stringify(value[key])} is not kebab-case`)
  }
  oneOf(value.region, `${where}.region`, REGIONS)
  oneOf(value.vendor, `${where}.vendor`, VENDORS)
  names(value.name, `${where}.name`)
  for (const key of ['website', 'docs_url', 'api_key_url']) url(value[key], `${where}.${key}`)
  for (const key of ['icon', 'icon_dark']) icon(value[key], `${where}.${key}`)
  if (!Array.isArray(value.plans) || !value.plans.length) return fail(`${where}.plans`, 'expected at least one plan')
  unique(value.plans, `${where}.plans`)
  value.plans.forEach((item, index) => plan(item, `${where}.plans[${item?.id ?? index}]`))
}

let catalog
try {
  catalog = JSON.parse(fs.readFileSync(path.join(root, 'providers.v1.json'), 'utf8'))
} catch (error) {
  console.error(`providers.v1.json: ${error.message}`)
  process.exit(1)
}

if (fields(catalog, 'providers.v1.json', ['schema_version', 'providers'])) {
  if (catalog.schema_version !== 1) fail('schema_version', 'expected 1')
  if (!Array.isArray(catalog.providers)) {
    fail('providers', 'expected an array')
  } else {
    unique(catalog.providers, 'providers')
    catalog.providers.forEach((item, index) => provider(item, item?.id ?? `providers[${index}]`))
    for (const [region, id] of Object.entries(FIRST)) {
      const first = catalog.providers.find((item) => item?.region === region)?.id
      if (first !== id) fail('providers', `the first ${region} entry must be '${id}', found '${first}'`)
    }
  }
}

if (errors.length) {
  console.error(`Provider catalog check failed (${errors.length}):\n${errors.map((error) => `- ${error}`).join('\n')}`)
  process.exit(1)
}
console.log(`Provider catalog check passed: ${catalog.providers.length} providers.`)
