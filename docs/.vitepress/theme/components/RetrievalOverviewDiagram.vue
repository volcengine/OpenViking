<script setup>
import { computed, useId } from 'vue'
import { useData } from 'vitepress'

const { lang } = useData()
const isZh = computed(() => lang.value.startsWith('zh'))
const id = useId()
const arrowId = `ret-arrow-${id}`

const t = (en, zh) => (isZh.value ? zh : en)
const cols = [98, 266, 434, 602]
</script>

<template>
  <figure class="ret-diagram">
    <svg viewBox="0 0 700 374" role="img" :aria-labelledby="`${id}-t ${id}-d`">
      <title :id="`${id}-t`">{{ t('OpenViking retrieval architecture', 'OpenViking 检索能力全景') }}</title>
      <desc :id="`${id}-d`">
        {{ t(
          'Queries pass through unified path-prefix, tag, type, level, time, and ACL/Peer filters into four retrieval paths (find, search list, search context, and grep/glob), backed by dual-layer vector/BM25/path indexes and RAGFS.',
          '查询经统一的路径前缀、标签、类型/层级、时间与 ACL/Peer 过滤层进入四条检索路径（find、search 列表、search 上下文组装、grep/glob），底层由向量/BM25/路径索引与 RAGFS 双层存储支撑。'
        ) }}
      </desc>
      <defs>
        <marker :id="arrowId" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
          <path class="arrow-head" d="M1 1.5 9 5 1 8.5z" />
        </marker>
      </defs>

      <!-- Connecting arrows -->
      <g class="arrows" :marker-end="`url(#${arrowId})`">
        <path v-for="x in cols" :key="`in-${x}`" :d="`M${x} 76v32`" />
        <path v-for="x in cols" :key="`out-${x}`" :d="`M${x} 254v32`" />
      </g>

      <!-- Top bar: unified scope & filters -->
      <rect class="box core" x="18" y="10" width="664" height="66" rx="10" />
      <text class="name" x="350" y="32">{{ t('Unified Scope & Filters (Applied Across All Retrieval Paths)', '统一范围与过滤层（全链路生效）') }}</text>
      <text class="note" x="350" y="54">{{ t('Path Prefix (--uri) · Explicit Tags (--tags k=v) · Type & L0/L1/L2 · Time & Decay · ACL & Peer', '路径前缀（--uri） · 显式标签（--tags k=v） · 类型与 L0/L1/L2 · 时间与衰减 · ACL 与 Peer') }}</text>

      <!-- Dashed group around 4 retrieval paths -->
      <rect class="group" x="10" y="96" width="680" height="170" rx="12" />

      <!-- Card 1: find -->
      <rect class="box" x="22" y="110" width="152" height="144" rx="8" />
      <text class="code" x="98" y="134">find</text>
      <text class="sub" x="98" y="158">{{ t('Direct Lookup', '直查检索') }}</text>
      <text class="note" x="98" y="184">{{ t('Global vector search', '全局向量召回') }}</text>
      <text class="note" x="98" y="204">{{ t('Image / pure filter', '以图搜图 / 纯过滤') }}</text>
      <text class="note" x="98" y="224">{{ t('No rerank · low latency', '不重排 · 低延迟') }}</text>

      <!-- Card 2: search (list) -->
      <rect class="box" x="190" y="110" width="152" height="144" rx="8" />
      <text class="code" x="266" y="134">search (list)</text>
      <text class="sub" x="266" y="158">{{ t('Ranked Search', '排序检索') }}</text>
      <text class="note" x="266" y="184">{{ t('Session intent & plan', '会话意图与查询规划') }}</text>
      <text class="note" x="266" y="204">{{ t('Semantic or BM25', '语义或 BM25 关键词') }}</text>
      <text class="note" x="266" y="224">{{ t('Rerank · Item search', '重排 · Item 聚合') }}</text>

      <!-- Card 3: search (context) -->
      <rect class="box" x="358" y="110" width="152" height="144" rx="8" />
      <text class="code" x="434" y="134">search (context)</text>
      <text class="sub" x="434" y="158">{{ t('Context Assembly', '上下文组装') }}</text>
      <text class="note" x="434" y="184">{{ t('Token budget & quotas', 'Token 预算与六桶配额') }}</text>
      <text class="note" x="434" y="204">{{ t('Tier fallback & dedup', '档位退档与跨轮去重') }}</text>
      <text class="note" x="434" y="224">{{ t('Digest rewrite · XML', '摘要重写 · 直出 XML') }}</text>

      <!-- Card 4: grep / glob -->
      <rect class="box" x="526" y="110" width="152" height="144" rx="8" />
      <text class="code" x="602" y="134">grep / glob</text>
      <text class="sub" x="602" y="158">{{ t('Exact & Pattern', '正则与通配') }}</text>
      <text class="note" x="602" y="184">{{ t('Rust regex line match', 'Rust 正则逐行匹配') }}</text>
      <text class="note" x="602" y="204">{{ t('Indexed or strict scan', '索引加速或 strict 直扫') }}</text>
      <text class="note" x="602" y="224">{{ t('Multi-URI path glob', '多根路径通配匹配') }}</text>

      <!-- Bottom storage layer -->
      <rect class="box" x="18" y="288" width="320" height="72" rx="8" />
      <text class="name" x="178" y="313">{{ t('Vector · BM25 · Path & Tag Index', '向量 · BM25 · 路径与标签索引') }}</text>
      <text class="note" x="178" y="337">{{ t('Local / VikingDB / pgvector · Metadata & ACL', 'Local / VikingDB / pgvector · 元数据与 ACL') }}</text>

      <rect class="box" x="362" y="288" width="320" height="72" rx="8" />
      <text class="name" x="522" y="313">{{ t('RAGFS Virtual Filesystem', 'RAGFS 虚拟文件系统') }}</text>
      <text class="note" x="522" y="337">{{ t('L0 (.abstract) · L1 (.overview) · L2 Source', 'L0 摘要 · L1 概览 · L2 原始正文') }}</text>
    </svg>
  </figure>
</template>

<style scoped>
.ret-diagram {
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

.name {
  font-size: 14px;
  font-weight: 600;
  fill: var(--vp-c-text-1);
}

.code {
  font-family: var(--vp-font-family-mono);
  font-size: 13px;
  font-weight: 600;
  fill: var(--vp-c-brand-1);
}

.sub {
  font-size: 13px;
  font-weight: 600;
  fill: var(--vp-c-text-1);
}

.note {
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

.arrows path {
  fill: none;
  stroke: var(--vp-c-text-3);
  stroke-width: 1.4;
}

.arrow-head {
  fill: var(--vp-c-text-3);
}
</style>
