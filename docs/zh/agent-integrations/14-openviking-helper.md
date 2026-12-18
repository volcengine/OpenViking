---
head:
  - - meta
    - name: robots
      content: noindex
  - - meta
    - http-equiv: refresh
      content: 0; url=/zh/agent-integrations/14-openviking-desktop
---

# 已迁移至 OpenViking Desktop

OpenViking Helper 已升级并替换为 [OpenViking Desktop](./14-openviking-desktop.md)。

如果没有自动跳转，请直接访问 [OpenViking Desktop 文档](./14-openviking-desktop.md)。

<script setup>
import { onMounted } from 'vue'
import { withBase } from 'vitepress'

onMounted(() => {
  const target = withBase('/zh/agent-integrations/14-openviking-desktop')
  window.location.replace(`${target}${window.location.search}${window.location.hash}`)
})
</script>
