<script setup lang="ts">
import { reactive, watch } from 'vue'
import { useData, withBase } from 'vitepress'
import type { DefaultTheme } from 'vitepress/theme'

// docs-sections owns a flat list of pages within each editorial group.
// Groups with `collapsed: true` start folded and open automatically when active.
const props = defineProps<{ items: DefaultTheme.SidebarItem[] }>()
const { page } = useData()

// Brand assets match the website integrations; keep monochrome marks legible in dark mode.
const brands: Record<string, { file: string; invert?: boolean; dark?: string }> = {
  'claude-code': { file: 'claude-code.svg' },
  'codex': { file: 'codex.svg', invert: true },
  'cursor': { file: 'cursor.svg', invert: true },
  'trae': { file: 'trae.svg' },
  'codebuddy': { file: 'codebuddy.svg', invert: true },
  'qoder': { file: 'qoder.svg', dark: 'qoder-dark.svg' },
  'copilot': { file: 'copilot.svg', invert: true },
  'zcode': { file: 'zcode.svg', invert: true },
  'kimicode': { file: 'kimi-code.svg', invert: true },
  'antigravity': { file: 'antigravity.svg' },
  'mcode': { file: 'minimax.svg' },
  'opencode': { file: 'opencode.svg', invert: true },
  'dsh': { file: 'logos/dsh.svg', dark: 'logos/dsh-dark.svg' },
  'openclaw': { file: 'openclaw.jpg' },
  'hermes': { file: 'hermes-agent.png' },
  'pi': { file: 'pi.svg', invert: true },
  'langchain-langgraph': { file: 'langchain.svg' }
}

const toggled = reactive<Record<string, boolean>>({})

function brand(link?: string) {
  return brands[link?.split('/').at(-1) ?? '']
}
function normalize(path: string) {
  return path.split(/[?#]/)[0].replace(/^\//, '').replace(/\.(md|html)$/, '').replace(/\/$/, '')
}
function active(link?: string) {
  return !!link && normalize(link) === normalize(page.value.relativePath)
}
function hasActiveItem(group: DefaultTheme.SidebarItem) {
  return !!group.items?.some(entry => active(entry.link))
}
function isCollapsed(group: DefaultTheme.SidebarItem) {
  if (group.collapsed === undefined) return false
  const key = group.text ?? ''
  if (key in toggled) return toggled[key]
  return group.collapsed && !hasActiveItem(group)
}
function toggleGroup(group: DefaultTheme.SidebarItem) {
  const key = group.text ?? ''
  toggled[key] = !isCollapsed(group)
}

watch(
  () => page.value.relativePath,
  () => {
    for (const group of props.items) {
      if (group.collapsed !== undefined && hasActiveItem(group)) {
        toggled[group.text ?? ''] = false
      }
    }
  }
)
</script>

<template>
  <section v-for="group in items" :key="group.text" class="group ov-sidebar-group">
    <button
      v-if="group.text && group.collapsed !== undefined"
      type="button"
      class="ov-sidebar-heading ov-sidebar-toggle"
      :aria-expanded="!isCollapsed(group)"
      @click="toggleGroup(group)"
    >
      <span>{{ group.text }}</span>
      <svg class="ov-sidebar-chevron" :class="{ 'is-collapsed': isCollapsed(group) }" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        <path d="m6 9 6 6 6-6" />
      </svg>
    </button>
    <h2 v-else-if="group.text" class="ov-sidebar-heading">{{ group.text }}</h2>
    <ul v-show="!isCollapsed(group)" class="ov-sidebar-pages">
      <li v-for="item in group.items" :key="item.link">
        <a v-if="item.link" class="ov-sidebar-page" :class="{ 'has-brand': group.items?.some(entry => brand(entry.link)) }" :href="withBase(item.link)"
          :aria-current="active(item.link) ? 'page' : undefined" :target="item.target" :rel="item.rel">
          <span v-if="brand(item.link)" class="ov-sidebar-brand" aria-hidden="true">
            <img :src="withBase('/integrations/' + brand(item.link).file)" alt="" width="18" height="18"
              :class="{ 'invert-dark': brand(item.link).invert, 'light-only': brand(item.link).dark }" />
            <img v-if="brand(item.link).dark" :src="withBase('/integrations/' + brand(item.link).dark)"
              alt="" width="18" height="18" class="dark-only" />
          </span>
          <svg v-else-if="group.items?.some(entry => brand(entry.link))" class="ov-sidebar-brand" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2m20 0v-2a4 4 0 0 0-3-3.87M16 3.13a4 4 0 0 1 0 7.75" /><circle cx="9" cy="7" r="4" />
          </svg>
          <span v-html="item.text" />
        </a>
      </li>
    </ul>
  </section>
</template>

<style scoped>
.ov-sidebar-group { margin-inline: -8px; padding: 16px 0 4px; }
.ov-sidebar-group + .ov-sidebar-group { padding-top: 20px; }
.ov-sidebar-group:last-of-type { padding-bottom: 24px; }
.ov-sidebar-heading { margin: 0 0 8px; padding: 0 10px; color: #6d706b; font-size: 12px; font-weight: 700; line-height: 20px; letter-spacing: .06em; cursor: default; }
.dark .ov-sidebar-heading { color: #a3a59e; }
.ov-sidebar-toggle { display: flex; width: 100%; align-items: center; justify-content: space-between; border: 0; border-radius: 4px; background: transparent; padding: 4px 10px; text-align: left; cursor: pointer; }
.ov-sidebar-toggle:hover { background: var(--vp-c-bg-soft); color: var(--vp-c-text-1); }
.ov-sidebar-toggle:focus-visible { outline: 2px solid var(--vp-c-brand-1); outline-offset: 2px; }
.ov-sidebar-chevron { flex-shrink: 0; transition: transform 0.16s ease; }
.ov-sidebar-chevron.is-collapsed { transform: rotate(-90deg); }
.ov-sidebar-pages { list-style: none; margin: 0; padding: 0; }
.ov-sidebar-pages li + li { margin-top: 2px; }
.ov-sidebar-page { display: block; padding: 6px 8px; border-left: 2px solid transparent; border-radius: 4px; color: var(--vp-c-text-1); font-size: 14px; font-weight: 400; line-height: 22px; overflow-wrap: anywhere; }
.ov-sidebar-page[aria-current=page] { border-left-color: var(--vp-c-brand-1); background: var(--vp-c-brand-soft); color: var(--vp-c-brand-1); font-weight: 500; }
.ov-sidebar-page:focus-visible { outline: 2px solid var(--vp-c-brand-1); outline-offset: 2px; }
.ov-sidebar-page.has-brand { display: flex; align-items: flex-start; gap: 10px; }
.ov-sidebar-brand { display: block; flex: 0 0 18px; width: 18px; height: 18px; margin-top: 2px; }
.ov-sidebar-brand img { display: block; width: 18px; height: 18px; object-fit: contain; }
.ov-sidebar-brand img[src$="/pi.svg"] { transform: scale(1.6); }
.ov-sidebar-brand .dark-only { display: none; }
.dark .ov-sidebar-brand .invert-dark { filter: invert(1); }
.dark .ov-sidebar-brand .light-only { display: none; }
.dark .ov-sidebar-brand .dark-only { display: block; }
@media (hover: hover) { .ov-sidebar-page:hover { background: var(--vp-c-bg-soft); color: var(--vp-c-text-1); } }
</style>
