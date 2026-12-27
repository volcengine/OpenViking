<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { useData, withBase } from 'vitepress'
import { sectionForPage, sections, type Locale } from '../docs-sections'

const { page, lang } = useData()
const detailsEl = ref<HTMLDetailsElement | null>(null)
const locale = computed<Locale>(() => (lang.value.startsWith('zh') ? 'zh' : 'en'))
const current = computed(() => sectionForPage(page.value.relativePath))

watch(
  () => page.value.relativePath,
  () => {
    if (detailsEl.value) detailsEl.value.open = false
  }
)

function closeMenu() {
  if (detailsEl.value) detailsEl.value.open = false
}
</script>

<template>
  <details v-if="current" ref="detailsEl" class="ov-section-switcher">
    <summary class="ov-section-trigger" :aria-label="locale === 'zh' ? '切换文档主题' : 'Switch documentation section'">
      <span class="ov-section-kicker">{{ locale === 'zh' ? '当前主题' : 'Section' }}</span>
      <span class="ov-section-current">
        <span>{{ current[locale] }}</span>
        <svg class="ov-section-caret" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <path d="m6 9 6 6 6-6" />
        </svg>
      </span>
    </summary>
    <nav class="ov-section-menu" :aria-label="locale === 'zh' ? '文档主题导航' : 'Documentation sections'">
      <a
        v-for="section in sections"
        :key="section.id"
        class="ov-section-option"
        :class="{ 'is-active': section.id === current.id }"
        :aria-current="section.id === current.id ? 'true' : undefined"
        :href="withBase(`/${locale}/${section.entry}`)"
        @click="closeMenu"
      >
        <span>{{ section[locale] }}</span>
        <svg v-if="section.id === current.id" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <path d="M20 6 9 17l-5-5" />
        </svg>
      </a>
    </nav>
  </details>
</template>

<style scoped>
.ov-section-switcher {
  position: relative;
  margin: 12px -8px 4px;
  padding-bottom: 12px;
  border-bottom: 1px solid var(--vp-c-divider);
}
.ov-section-trigger {
  display: flex;
  flex-direction: column;
  gap: 2px;
  padding: 8px 10px;
  border: 1px solid var(--vp-c-divider);
  border-radius: 6px;
  background: var(--vp-c-bg-soft);
  cursor: pointer;
  list-style: none;
  transition: border-color 0.15s, background-color 0.15s;
}
.ov-section-trigger::-webkit-details-marker {
  display: none;
}
.ov-section-trigger:hover {
  border-color: var(--vp-c-brand-1);
}
.ov-section-trigger:focus-visible {
  outline: 2px solid var(--vp-c-brand-1);
  outline-offset: 2px;
}
.ov-section-kicker {
  font-size: 11px;
  line-height: 1.2;
  color: var(--vp-c-text-2);
}
.ov-section-current {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  font-size: 14px;
  font-weight: 600;
  line-height: 20px;
  color: var(--vp-c-text-1);
}
.ov-section-caret {
  flex-shrink: 0;
  color: var(--vp-c-text-2);
  transition: transform 0.18s ease;
}
.ov-section-switcher[open] .ov-section-caret {
  transform: rotate(180deg);
}
.ov-section-menu {
  display: flex;
  flex-direction: column;
  gap: 2px;
  margin-top: 6px;
  padding: 4px;
  border: 1px solid var(--vp-c-divider);
  border-radius: 6px;
  background: var(--vp-c-bg);
}
.ov-section-option {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 6px 8px;
  border-radius: 4px;
  color: var(--vp-c-text-1);
  font-size: 13px;
  line-height: 18px;
  text-decoration: none;
}
.ov-section-option:hover {
  background: var(--vp-c-bg-soft);
}
.ov-section-option.is-active {
  background: var(--vp-c-brand-soft);
  color: var(--vp-c-brand-1);
  font-weight: 600;
}
</style>
