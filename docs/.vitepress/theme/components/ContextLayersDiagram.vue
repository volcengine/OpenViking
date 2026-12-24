<script setup>
import { computed, useId } from 'vue'
import { useData } from 'vitepress'

const { lang } = useData()
const isZh = computed(() => lang.value.startsWith('zh'))
const id = useId()
const arrowId = `ctx-arrow-${id}`
const t = (en, zh) => (isZh.value ? zh : en)
</script>

<template>
  <figure class="ctx-diagram">
    <svg viewBox="0 0 700 326" role="img" :aria-labelledby="`${id}-t ${id}-d`">
      <title :id="`${id}-t`">{{ t('OpenViking context types and L0/L1/L2 progressive loading', 'OpenViking 五类上下文与 L0/L1/L2 渐进式分层模型') }}</title>
      <desc :id="`${id}-d`">
        {{ t(
          'Five context forms (Resource, Memory, Skill, Rule, Live Context) share the viking:// filesystem and progressive loading across L0 abstract (~256 chars), L1 overview (~4,000 chars), and L2 full source or live MCP output.',
          '资源、记忆、技能、规则与实时上下文五类形态统一挂载在 viking:// 文件系统下，并按 L0 摘要（约 256 字）、L1 概览（约 4,000 字）与 L2 完整正文或实时 MCP 结果渐进式加载。'
        ) }}
      </desc>
      <defs>
        <marker :id="arrowId" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
          <path class="arrow-head" d="M1 1.5 9 5 1 8.5z" />
        </marker>
      </defs>

      <!-- Top row: 5 context types -->
      <rect class="group" x="10" y="8" width="680" height="84" rx="12" />
      <text class="label" x="350" y="25">{{ t('FIVE CONTEXT FORMS UNDER viking://', 'viking:// 下的五类上下文形态') }}</text>

      <rect class="box" x="22" y="38" width="122" height="44" rx="7" />
      <text class="name" x="83" y="54">{{ t('Resource', '资源') }}</text>
      <text class="note" x="83" y="71">{{ t('Docs & code', '文档 / 代码库') }}</text>

      <rect class="box" x="154" y="38" width="122" height="44" rx="7" />
      <text class="name" x="215" y="54">{{ t('Memory', '记忆') }}</text>
      <text class="note" x="215" y="71">{{ t('Facts & lessons', '偏好 / 事实 / 经验') }}</text>

      <rect class="box" x="286" y="38" width="122" height="44" rx="7" />
      <text class="name" x="347" y="54">{{ t('Skill', '技能') }}</text>
      <text class="note" x="347" y="71">SKILL.md</text>

      <rect class="box" x="418" y="38" width="122" height="44" rx="7" />
      <text class="name" x="479" y="54">{{ t('Rule (Beta)', '规则（Beta）') }}</text>
      <text class="note" x="479" y="71">{{ t('Hard constraints', '编译式强约束') }}</text>

      <rect class="box" x="550" y="38" width="128" height="44" rx="7" />
      <text class="name" x="614" y="54">{{ t('Live Context', '实时上下文') }}</text>
      <text class="note" x="614" y="71">{{ t('Live MCP nodes', 'MCP 实时节点') }}</text>

      <!-- Down arrow -->
      <path class="arrow" d="M350 92v26" :marker-end="`url(#${arrowId})`" />

      <!-- Progressive loading tiers -->
      <rect class="box core" x="130" y="120" width="440" height="52" rx="8" />
      <text class="tier" x="166" y="146">L0</text>
      <text class="name-left" x="196" y="138">{{ t('Abstract (.abstract.md)', '摘要（.abstract.md）') }}</text>
      <text class="note-left" x="196" y="156">{{ t('≤ 256 chars · Vector retrieval & rapid directory screening', '默认 ≤ 256 字符 · 向量召回与快速相关性过滤') }}</text>

      <path class="arrow" d="M350 172v20" :marker-end="`url(#${arrowId})`" />

      <rect class="box" x="76" y="194" width="548" height="52" rx="8" />
      <text class="tier" x="112" y="220">L1</text>
      <text class="name-left" x="142" y="212">{{ t('Overview (.overview.md)', '概览（.overview.md）') }}</text>
      <text class="note-left" x="142" y="230">{{ t('≤ 4,000 chars · Reranking, directory navigation & L2 selection', '默认 ≤ 4,000 字符 · 重排、目录导航与决定加载哪些 L2') }}</text>

      <path class="arrow" d="M350 246v20" :marker-end="`url(#${arrowId})`" />

      <rect class="box" x="22" y="268" width="656" height="50" rx="8" />
      <text class="tier" x="58" y="293">L2</text>
      <text class="name-left" x="88" y="285">{{ t('Detail (Source files, parsed Markdown, or Live MCP Result)', '详情（原始/解析后正文，或实时上下文调用结果）') }}</text>
      <text class="note-left" x="88" y="303">{{ t('Full content loaded only on demand — keeps prompt windows compact', '按需完整读取 · 避免把整棵知识树直接塞进提示词窗口') }}</text>
    </svg>
  </figure>
</template>

<style scoped>
.ctx-diagram {
  max-width: 720px;
  margin: 20px auto;
}

svg {
  display: block;
  width: 100%;
  height: auto;
  font-family: inherit;
}

text {
  text-anchor: middle;
  dominant-baseline: middle;
}

.label {
  font-size: 11px;
  font-weight: 600;
  letter-spacing: 0.04em;
  fill: var(--vp-c-text-3);
}

.name {
  font-size: 13.5px;
  font-weight: 600;
  fill: var(--vp-c-text-1);
}

.note {
  font-size: 11.5px;
  fill: var(--vp-c-text-2);
}

.tier {
  font-family: var(--vp-font-family-mono);
  font-size: 15px;
  font-weight: 700;
  fill: var(--vp-c-brand-1);
}

.name-left {
  text-anchor: start;
  font-size: 13.5px;
  font-weight: 600;
  fill: var(--vp-c-text-1);
}

.note-left {
  text-anchor: start;
  font-size: 12px;
  fill: var(--vp-c-text-2);
}

.box {
  fill: var(--vp-c-bg-soft);
  stroke: var(--vp-c-divider);
  stroke-width: 1;
}

.box.core {
  stroke: var(--vp-c-brand-1);
  stroke-width: 1.5;
}

.group {
  fill: none;
  stroke: var(--vp-c-divider);
  stroke-width: 1;
  stroke-dasharray: 5 4;
}

.arrow {
  fill: none;
  stroke: var(--vp-c-text-3);
  stroke-width: 1.4;
}

.arrow-head {
  fill: var(--vp-c-text-3);
}
</style>
