<script setup lang="ts">
import { computed, ref } from 'vue'
import { useData, withBase } from 'vitepress'
import rawSchema from '../../../images/schemas/ov.conf.schema.json'

interface SchemaNode {
  $ref?: string
  anyOf?: SchemaNode[]
  oneOf?: SchemaNode[]
  type?: string | string[]
  enum?: unknown[]
  const?: unknown
  default?: unknown
  description?: string
  title?: string
  properties?: Record<string, SchemaNode>
  additionalProperties?: boolean | SchemaNode
  items?: SchemaNode
  minimum?: number
  maximum?: number
  exclusiveMinimum?: number
  exclusiveMaximum?: number
}

interface FieldRow {
  path: string
  group: string
  type: string
  defaultVal: string
  description: string
}

interface GroupDef {
  id: string
  en: string
  zh: string
  keys: string[]
}

const GROUPS: GroupDef[] = [
  {
    id: 'models',
    en: 'Models',
    zh: '模型',
    keys: ['embedding', 'vlm', 'query_planner', 'rerank']
  },
  {
    id: 'storage',
    en: 'Storage & Cache',
    zh: '存储与缓存',
    keys: ['storage', 'cache']
  },
  {
    id: 'retrieval',
    en: 'Retrieval & Rules',
    zh: '检索与规则',
    keys: ['retrieval', 'grep', 'glob', 'rules']
  },
  {
    id: 'memory',
    en: 'Memory & Expiry',
    zh: '记忆与到期',
    keys: ['memory', 'expiry']
  },
  {
    id: 'parsers',
    en: 'Parsers & Workers',
    zh: '解析器与队列',
    keys: [
      'queue_workers',
      'parser',
      'pdf',
      'code',
      'directory',
      'feishu',
      'anydoc',
      'image',
      'audio',
      'video',
      'markdown',
      'html',
      'text',
      'webfeed',
      'parser_api',
      'compile_api'
    ]
  },
  {
    id: 'security',
    en: 'Encryption & Log',
    zh: '加密与日志',
    keys: ['encryption', 'log']
  },
  {
    id: 'integrations',
    en: 'Gateway & Integrations',
    zh: '网关与集成',
    keys: ['gateway', 'oauth', 'git', 'telemetry', 'ingest', 'connector', 'prompts']
  },
  {
    id: 'general',
    en: 'General',
    zh: '顶层与通用',
    keys: [
      'service_name',
      'default_account',
      'default_user',
      'default_agent',
      'enable_default_resources',
      'output_language_override',
      'language_fallback',
      'allow_private_networks',
      'enable_watch_scheduler',
      'reconcile_system_assets_on_startup',
      'agent_evolution',
      'semantic',
      'runtime_config'
    ]
  }
]

const DEPRECATED_TOP_KEYS = new Set([
  'auto_generate_l0',
  'auto_generate_l1',
  'default_search_limit',
  'default_search_mode',
  'watch_leader_provider'
])

const defs: Record<string, SchemaNode> = (rawSchema as unknown as { $defs?: Record<string, SchemaNode> }).$defs ?? {}
const rootProps: Record<string, SchemaNode> =
  (rawSchema as unknown as { properties?: Record<string, SchemaNode> }).properties ?? {}

function resolveRef(node: SchemaNode): { node: SchemaNode; refName: string | null } {
  if (!node.$ref) return { node, refName: null }
  const refName = node.$ref.split('/').pop() ?? null
  const target = refName ? defs[refName] : undefined
  if (!target) return { node, refName }
  const { $ref: _ignored, ...rest } = node
  return { node: { ...target, ...rest }, refName }
}

function unwrapNullable(node: SchemaNode): { node: SchemaNode; nullable: boolean; refName: string | null } {
  const first = resolveRef(node)
  let current = first.node
  let refName = first.refName
  let nullable = false

  if (Array.isArray(current.anyOf) && current.anyOf.length > 0) {
    const nonNull = current.anyOf.filter((o) => o.type !== 'null')
    if (nonNull.length < current.anyOf.length) nullable = true
    if (nonNull.length === 1) {
      const inner = resolveRef(nonNull[0])
      const { anyOf: _a, ...rest } = current
      current = { ...inner.node, ...rest }
      refName = refName ?? inner.refName
    }
  }
  return { node: current, nullable, refName }
}

function formatType(node: SchemaNode, nullable: boolean): string {
  let base = ''
  if (node.const !== undefined) {
    base = JSON.stringify(node.const)
  } else if (Array.isArray(node.enum)) {
    base = node.enum.map((v) => JSON.stringify(v)).join(' | ')
  } else if (Array.isArray(node.anyOf)) {
    const parts = node.anyOf
      .filter((o) => o.type !== 'null')
      .map((o) => {
        const u = unwrapNullable(o)
        return formatType(u.node, false)
      })
    base = [...new Set(parts)].join(' | ') || 'any'
  } else if (node.type === 'array') {
    const itemType = node.items ? formatType(unwrapNullable(node.items).node, false) : 'any'
    base = `${itemType}[]`
  } else if (typeof node.type === 'string') {
    base = node.type
    const bounds: string[] = []
    if (node.minimum !== undefined) bounds.push(`>= ${node.minimum}`)
    if (node.exclusiveMinimum !== undefined) bounds.push(`> ${node.exclusiveMinimum}`)
    if (node.maximum !== undefined) bounds.push(`<= ${node.maximum}`)
    if (node.exclusiveMaximum !== undefined) bounds.push(`< ${node.exclusiveMaximum}`)
    if (bounds.length) base += ` (${bounds.join(', ')})`
  } else if (node.properties) {
    base = 'object'
  } else {
    base = 'any'
  }
  return nullable && !base.includes('null') ? `${base} | null` : base
}

function formatDefault(val: unknown): string {
  if (val === undefined) return '—'
  const text = JSON.stringify(val)
  return text.length > 48 ? `${text.slice(0, 45)}…` : text
}

function flattenProps(
  props: Record<string, SchemaNode>,
  group: string,
  prefix: string,
  seen: Set<string>,
  depth: number,
  out: FieldRow[]
) {
  for (const [key, raw] of Object.entries(props)) {
    const path = prefix ? `${prefix}.${key}` : key
    const { node, nullable, refName } = unwrapNullable(raw)

    if (node.properties && depth < 4 && (!refName || !seen.has(refName))) {
      const nextSeen = new Set(seen)
      if (refName) nextSeen.add(refName)
      flattenProps(node.properties, group, path, nextSeen, depth + 1, out)
      continue
    }

    if (
      !node.properties &&
      node.additionalProperties &&
      typeof node.additionalProperties === 'object' &&
      depth < 3
    ) {
      const valUnwrapped = unwrapNullable(node.additionalProperties)
      if (valUnwrapped.node.properties && (!valUnwrapped.refName || !seen.has(valUnwrapped.refName))) {
        const nextSeen = new Set(seen)
        if (valUnwrapped.refName) nextSeen.add(valUnwrapped.refName)
        flattenProps(valUnwrapped.node.properties, group, `${path}.<name>`, nextSeen, depth + 1, out)
        continue
      }
    }

    out.push({
      path,
      group,
      type: formatType(node, nullable),
      defaultVal: formatDefault(node.default),
      description: (node.description ?? '').trim()
    })
  }
}

const keyToGroup = new Map<string, string>()
for (const g of GROUPS) {
  for (const k of g.keys) keyToGroup.set(k, g.id)
}

const ALL_ROWS: FieldRow[] = []
for (const g of GROUPS) {
  for (const topKey of g.keys) {
    const prop = rootProps[topKey]
    if (!prop) continue
    flattenProps({ [topKey]: prop }, g.id, '', new Set<string>(), 0, ALL_ROWS)
  }
}
for (const [topKey, prop] of Object.entries(rootProps)) {
  if (keyToGroup.has(topKey) || DEPRECATED_TOP_KEYS.has(topKey)) continue
  flattenProps({ [topKey]: prop }, 'general', '', new Set<string>(), 0, ALL_ROWS)
}

const { lang } = useData()
const isZh = computed(() => lang.value.startsWith('zh'))
const t = (en: string, zh: string) => (isZh.value ? zh : en)

const activeGroup = ref<string>('models')
const query = ref<string>('')
const copiedPath = ref<string>('')

const groupCounts = computed(() => {
  const counts: Record<string, number> = { all: ALL_ROWS.length }
  for (const row of ALL_ROWS) {
    counts[row.group] = (counts[row.group] ?? 0) + 1
  }
  return counts
})

const filteredRows = computed(() => {
  const q = query.value.trim().toLowerCase()
  if (q) {
    return ALL_ROWS.filter(
      (r) =>
        r.path.toLowerCase().includes(q) ||
        r.type.toLowerCase().includes(q) ||
        r.description.toLowerCase().includes(q) ||
        r.defaultVal.toLowerCase().includes(q)
    )
  }
  if (activeGroup.value === 'all') return ALL_ROWS
  return ALL_ROWS.filter((r) => r.group === activeGroup.value)
})

const schemaHref = computed(() => withBase('/schemas/ov.conf.schema.json'))

async function copyPath(path: string) {
  try {
    await navigator.clipboard.writeText(path)
    copiedPath.value = path
    setTimeout(() => {
      if (copiedPath.value === path) copiedPath.value = ''
    }, 1200)
  } catch {
    /* Clipboard unavailable */
  }
}
</script>

<template>
  <div class="ov-schema-explorer">
    <div class="ov-schema-toolbar">
      <div class="ov-schema-search">
        <input
          v-model="query"
          type="search"
          :placeholder="t('Filter fields by path, default, or description (e.g. sparse_weight, pathlock, mineru)...', '按字段路径、默认值或说明搜索（如 sparse_weight、pathlock、mineru）...')"
          :aria-label="t('Search configuration fields', '搜索配置字段')"
        />
        <button
          v-if="query"
          type="button"
          class="ov-schema-clear"
          @click="query = ''"
        >
          {{ t('Clear', '清除') }}
        </button>
      </div>
      <div class="ov-schema-meta">
        <span>
          {{
            isZh
              ? `显示 ${filteredRows.length} / ${ALL_ROWS.length} 个字段`
              : `Showing ${filteredRows.length} of ${ALL_ROWS.length} fields`
          }}
        </span>
        <a :href="schemaHref" target="_blank" rel="noopener">
          ov.conf.schema.json ↗
        </a>
      </div>
    </div>

    <div v-if="!query" class="ov-schema-tabs" role="tablist">
      <button
        v-for="g in GROUPS"
        :key="g.id"
        type="button"
        role="tab"
        :aria-selected="activeGroup === g.id"
        :class="['ov-schema-tab', { active: activeGroup === g.id }]"
        @click="activeGroup = g.id"
      >
        <span>{{ isZh ? g.zh : g.en }}</span>
        <span class="ov-schema-count">{{ groupCounts[g.id] ?? 0 }}</span>
      </button>
      <button
        type="button"
        role="tab"
        :aria-selected="activeGroup === 'all'"
        :class="['ov-schema-tab', { active: activeGroup === 'all' }]"
        @click="activeGroup = 'all'"
      >
        <span>{{ t('All', '全部') }}</span>
        <span class="ov-schema-count">{{ groupCounts.all }}</span>
      </button>
    </div>

    <div class="ov-schema-table-wrap">
      <table v-if="filteredRows.length > 0" class="ov-schema-table">
        <thead>
          <tr>
            <th>{{ t('Field Path', '字段路径') }}</th>
            <th>{{ t('Type', '类型') }}</th>
            <th>{{ t('Default', '默认值') }}</th>
            <th>{{ t('Description', '说明') }}</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="row in filteredRows" :key="row.path">
            <td class="col-path">
              <button
                type="button"
                class="ov-path-btn"
                :title="t('Click to copy path', '点击复制字段路径')"
                @click="copyPath(row.path)"
              >
                <code>{{ row.path }}</code>
                <span v-if="copiedPath === row.path" class="ov-copied">{{ t('Copied', '已复制') }}</span>
              </button>
            </td>
            <td class="col-type"><code>{{ row.type }}</code></td>
            <td class="col-default"><code>{{ row.defaultVal }}</code></td>
            <td class="col-desc">{{ row.description || '—' }}</td>
          </tr>
        </tbody>
      </table>
      <p v-else class="ov-schema-empty">
        {{ t('No matching configuration fields.', '未找到匹配的配置字段。') }}
      </p>
    </div>
  </div>
</template>

<style scoped>
.ov-schema-explorer {
  margin: 16px 0 24px;
  border: 1px solid var(--vp-c-divider);
  border-radius: 10px;
  background: var(--vp-c-bg);
  overflow: hidden;
}

.ov-schema-toolbar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 12px 14px;
  background: var(--vp-c-bg-soft);
  border-bottom: 1px solid var(--vp-c-divider);
}

.ov-schema-search {
  display: flex;
  align-items: center;
  flex: 1 1 280px;
  gap: 6px;
}

.ov-schema-search input {
  width: 100%;
  padding: 7px 11px;
  font-size: 13px;
  border: 1px solid var(--vp-c-divider);
  border-radius: 6px;
  background: var(--vp-c-bg);
  color: var(--vp-c-text-1);
}

.ov-schema-search input:focus {
  outline: none;
  border-color: var(--vp-c-brand-1);
}

.ov-schema-clear {
  padding: 6px 10px;
  font-size: 12px;
  border: 1px solid var(--vp-c-divider);
  border-radius: 6px;
  background: var(--vp-c-bg);
  color: var(--vp-c-text-2);
  cursor: pointer;
}

.ov-schema-meta {
  display: flex;
  align-items: center;
  gap: 12px;
  font-size: 12px;
  color: var(--vp-c-text-2);
}

.ov-schema-meta a {
  font-family: var(--vp-font-family-mono);
  font-size: 12px;
  color: var(--vp-c-brand-1);
  text-decoration: none;
}

.ov-schema-tabs {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  padding: 10px 14px;
  border-bottom: 1px solid var(--vp-c-divider);
  background: var(--vp-c-bg);
}

.ov-schema-tab {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 4px 10px;
  font-size: 12.5px;
  border: 1px solid var(--vp-c-divider);
  border-radius: 999px;
  background: var(--vp-c-bg-soft);
  color: var(--vp-c-text-2);
  cursor: pointer;
  transition: border-color 0.15s, color 0.15s, background 0.15s;
}

.ov-schema-tab:hover {
  border-color: var(--vp-c-brand-1);
  color: var(--vp-c-text-1);
}

.ov-schema-tab.active {
  border-color: var(--vp-c-brand-1);
  background: var(--vp-c-brand-soft);
  color: var(--vp-c-brand-1);
  font-weight: 600;
}

.ov-schema-count {
  font-size: 11px;
  opacity: 0.78;
}

.ov-schema-table-wrap {
  max-height: 540px;
  overflow: auto;
}

.ov-schema-table {
  width: 100%;
  margin: 0 !important;
  border-collapse: collapse;
  font-size: 13px;
  display: table !important;
}

.ov-schema-table thead th {
  position: sticky;
  top: 0;
  z-index: 1;
  background: var(--vp-c-bg-soft);
  text-align: left;
  padding: 8px 12px;
  font-weight: 600;
  color: var(--vp-c-text-2);
  border-bottom: 1px solid var(--vp-c-divider);
  white-space: nowrap;
}

.ov-schema-table tbody td {
  padding: 7px 12px;
  border-bottom: 1px solid var(--vp-c-divider);
  vertical-align: top;
}

.ov-schema-table tbody tr:last-child td {
  border-bottom: none;
}

.col-path {
  min-width: 220px;
}

.col-type {
  white-space: nowrap;
}

.col-default {
  max-width: 180px;
  word-break: break-word;
}

.col-desc {
  min-width: 220px;
  color: var(--vp-c-text-2);
  line-height: 1.5;
}

.ov-path-btn {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 0;
  border: none;
  background: transparent;
  text-align: left;
  cursor: pointer;
}

.ov-path-btn:hover code {
  color: var(--vp-c-brand-1);
}

.ov-copied {
  font-size: 11px;
  color: var(--vp-c-brand-1);
}

.ov-schema-empty {
  padding: 24px;
  text-align: center;
  color: var(--vp-c-text-3);
  margin: 0;
}
</style>
