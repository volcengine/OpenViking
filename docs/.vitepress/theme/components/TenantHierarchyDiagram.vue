<script setup>
import { computed, useId } from 'vue'
import { useData } from 'vitepress'

const { lang } = useData()
const isZh = computed(() => lang.value.startsWith('zh'))
const id = useId()
const t = (en, zh) => (isZh.value ? zh : en)
</script>

<template>
  <figure class="tenant-diagram">
    <svg viewBox="0 0 700 300" role="img" :aria-labelledby="`${id}-t ${id}-d`">
      <title :id="`${id}-t`">{{ t('Account, User, Peer, and ACL isolation hierarchy', 'Account、User、Peer 与 ACL 三层隔离架构') }}</title>
      <desc :id="`${id}-d`">
        {{ t(
          'An Account provides a hard tenant boundary containing shared ACL-controlled resources, shared agent skills, and isolated User workspaces (viking://~/) that each organize private memories, resources, sessions, privacy secrets, and per-counterpart Peer subtrees restricted via actor_peer_id.',
          'Account 提供强租户隔离边界，内部包含受 ACL 控制的共享资源与共享技能，以及彼此隔离的 User 个人空间（viking://~/）；每个 User 空间下进一步划分为记忆、资源、会话、隐私配置与按协作对象隔离的 Peer 子树。'
        ) }}
      </desc>

      <!-- Outer Account boundary -->
      <rect class="outer" x="10" y="10" width="680" height="280" rx="12" />
      <text class="outer-title" x="28" y="34">{{ t('Account: acme (Hard Tenant Boundary — Isolated from Other Accounts)', 'Account: acme（强租户隔离边界 · 与其他账号完全不可见）') }}</text>

      <!-- Shared area -->
      <rect class="box core" x="26" y="52" width="648" height="60" rx="8" />
      <text class="name-left" x="42" y="73">{{ t('Account-Shared Space (ACL & Group Grants)', '账号共享空间（支持目录 ACL 与用户组授权）') }}</text>
      <text class="mono-left" x="42" y="95">viking://resources/...  ·  viking://agent/skills/...  ·  viking://agent/tools/...</text>

      <!-- User Alice -->
      <rect class="box" x="26" y="128" width="430" height="146" rx="8" />
      <text class="name-left" x="42" y="150">{{ t('User: alice  (alias viking://~/)', 'User: alice（个人别名 viking://~/）') }}</text>
      <text class="mono-left" x="42" y="172">memories/ · resources/ · skills/ · sessions/ · privacy/</text>

      <!-- Peers inside Alice -->
      <rect class="sub-box" x="42" y="188" width="190" height="72" rx="7" />
      <text class="sub-name" x="54" y="208">peers/review-agent/</text>
      <text class="note-left" x="54" y="227">{{ t('memories/ · resources/', 'Peer 记忆与资料') }}</text>
      <text class="badge" x="54" y="246">{{ t('Scoped by actor_peer_id', '受 actor_peer_id 限定') }}</text>

      <rect class="sub-box" x="246" y="188" width="194" height="72" rx="7" />
      <text class="sub-name" x="258" y="208">peers/partner-b/</text>
      <text class="note-left" x="258" y="227">{{ t('memories/ · resources/', 'Peer 记忆与资料') }}</text>
      <text class="note-left" x="258" y="246">{{ t('Hidden from review-agent', '对其他 Peer 视图不可见') }}</text>

      <!-- User Bob -->
      <rect class="box" x="472" y="128" width="202" height="146" rx="8" />
      <text class="name-left" x="488" y="150">User: bob</text>
      <text class="mono-left" x="488" y="172">viking://user/bob/</text>
      <text class="note-left" x="488" y="198">{{ t('Private memories, skills,', '私有记忆、技能、会话') }}</text>
      <text class="note-left" x="488" y="216">{{ t('sessions, privacy & peers', '隐私配置与 Peer 空间') }}</text>
      <text class="badge" x="488" y="248">{{ t('Isolated from alice', '与 alice 严格隔离') }}</text>
    </svg>
  </figure>
</template>

<style scoped>
.tenant-diagram {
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

.outer {
  fill: none;
  stroke: var(--vp-c-divider);
  stroke-width: 1.4;
  stroke-dasharray: 6 4;
}

.outer-title {
  font-size: 13px;
  font-weight: 600;
  fill: var(--vp-c-text-1);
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

.sub-box {
  fill: var(--vp-c-bg);
  stroke: var(--vp-c-divider);
  stroke-width: 1;
}

.name-left {
  font-size: 13.5px;
  font-weight: 600;
  fill: var(--vp-c-text-1);
}

.sub-name {
  font-family: var(--vp-font-family-mono);
  font-size: 12px;
  font-weight: 600;
  fill: var(--vp-c-text-1);
}

.mono-left {
  font-family: var(--vp-font-family-mono);
  font-size: 11.5px;
  fill: var(--vp-c-text-2);
}

.note-left {
  font-size: 11.5px;
  fill: var(--vp-c-text-2);
}

.badge {
  font-size: 11.5px;
  font-weight: 600;
  fill: var(--vp-c-brand-1);
}
</style>
