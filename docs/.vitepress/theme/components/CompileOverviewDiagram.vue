<script setup>
import { computed, useId } from 'vue'
import { useData } from 'vitepress'

const { lang } = useData()
const isZh = computed(() => lang.value.startsWith('zh'))
const id = useId()
const arrowId = `cmp-arrow-${id}`
const t = (en, zh) => (isZh.value ? zh : en)
</script>

<template>
  <figure class="cmp-diagram">
    <svg viewBox="0 0 700 286" role="img" :aria-labelledby="`${id}-t ${id}-d`">
      <title :id="`${id}-t`">{{ t('OpenViking context compilation architecture', 'OpenViking 上下文编译两条执行链路') }}</title>
      <desc :id="`${id}-d`">
        {{ t(
          'Context compilation has two distinct routes: Skill-based compilation runs in a Compile Runtime (VikingBot Direct or OpenSandbox) using named incremental configs to turn resources and sessions into LLM Wikis, Knowledge Graphs, Daily Reports, or Distilled Conclusions; Memory Consolidation (ov compile memory) runs in-process without VikingBot to deduplicate and compact existing memories in place.',
          '上下文编译包含两条独立路径：Skill 编译在 Compile Runtime（VikingBot Direct 或 OpenSandbox）中按命名配置增量执行，将资源与会话编译为 LLM Wiki、知识图谱、日报或知识蒸馏；记忆整理（ov compile memory）直接在服务端进程内就地整理已有记忆，无需 VikingBot。'
        ) }}
      </desc>
      <defs>
        <marker :id="arrowId" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
          <path class="arrow-head" d="M1 1.5 9 5 1 8.5z" />
        </marker>
      </defs>

      <!-- Route 1: Skill-based compile -->
      <rect class="group" x="10" y="10" width="680" height="148" rx="12" />
      <text class="label" x="26" y="30">{{ t('ROUTE 1 · SKILL-BASED COMPILATION (NAMED · INCREMENTAL · SCHEDULED)', '路径一 · Skill 编译（命名配置 · 增量基线 · 支持定时）') }}</text>

      <rect class="box" x="24" y="46" width="160" height="96" rx="8" />
      <text class="name" x="104" y="76">{{ t('Sources (--from)', '来源（--from）') }}</text>
      <text class="note" x="104" y="98">{{ t('Resources · Sessions', '资源 · 会话归档') }}</text>
      <text class="note" x="104" y="118">{{ t('Logs · Multi-corpus', '日志 · 多知识库') }}</text>

      <path class="arrow" d="M184 94h34" :marker-end="`url(#${arrowId})`" />

      <rect class="box core" x="220" y="46" width="224" height="96" rx="8" />
      <text class="name" x="332" y="72">{{ t('Compile Runtime + Skill', 'Compile Runtime + Skill') }}</text>
      <text class="note" x="332" y="95">{{ t('VikingBot (Direct / OpenSandbox)', 'VikingBot（Direct / OpenSandbox）') }}</text>
      <text class="note" x="332" y="116">{{ t('Incremental baseline · Idempotent', '增量基线 · 幂等重试') }}</text>

      <path class="arrow" d="M444 94h34" :marker-end="`url(#${arrowId})`" />

      <rect class="box" x="480" y="46" width="196" height="96" rx="8" />
      <text class="name" x="578" y="72">{{ t('Structured Outputs (--to)', '结构化产物（--to）') }}</text>
      <text class="note" x="578" y="95">{{ t('LLM Wiki · Knowledge Graph', 'LLM Wiki · 知识图谱') }}</text>
      <text class="note" x="578" y="116">{{ t('Daily Report · Distillation', '日报 · 知识蒸馏') }}</text>

      <!-- Route 2: In-process memory consolidation -->
      <rect class="group" x="10" y="172" width="680" height="104" rx="12" />
      <text class="label" x="26" y="192">{{ t('ROUTE 2 · IN-PROCESS MEMORY CONSOLIDATION (ONE-OFF · NO VIKINGBOT REQUIRED)', '路径二 · 进程内记忆整理（ov compile memory · 无需 VikingBot）') }}</text>

      <rect class="box" x="24" y="206" width="160" height="56" rx="8" />
      <text class="name" x="104" y="226">{{ t('Existing Memories', '已有记忆目录') }}</text>
      <text class="note" x="104" y="246">viking://~/memories</text>

      <path class="arrow" d="M184 234h34" :marker-end="`url(#${arrowId})`" />

      <rect class="box core" x="220" y="206" width="224" height="56" rx="8" />
      <text class="name" x="332" y="226">ov compile memory</text>
      <text class="note" x="332" y="246">{{ t('In-process · Strict --to boundary', '服务端进程内 · 严格 --to 写边界') }}</text>

      <path class="arrow" d="M444 234h34" :marker-end="`url(#${arrowId})`" />

      <rect class="box" x="480" y="206" width="196" height="56" rx="8" />
      <text class="name" x="578" y="226">{{ t('In-Place Compaction', '就地去重与合并') }}</text>
      <text class="note" x="578" y="246">{{ t('adds / updates / deletes + links', '保留事实 · 迁移引用链') }}</text>
    </svg>
  </figure>
</template>

<style scoped>
.cmp-diagram {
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
  dominant-baseline: middle;
}

.label {
  font-size: 11px;
  font-weight: 600;
  letter-spacing: 0.03em;
  fill: var(--vp-c-text-3);
}

.name {
  text-anchor: middle;
  font-size: 13.5px;
  font-weight: 600;
  fill: var(--vp-c-text-1);
}

.note {
  text-anchor: middle;
  font-size: 11.5px;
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
