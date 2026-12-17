---
head:
  - - meta
    - name: robots
      content: noindex
  - - meta
    - http-equiv: refresh
      content: 0; url=/en/agent-integrations/14-openviking-desktop
---

# Moved to OpenViking Desktop

OpenViking Helper has been replaced by [OpenViking Desktop](./14-openviking-desktop.md).

If you are not redirected automatically, open the [OpenViking Desktop guide](./14-openviking-desktop.md).

<script setup>
import { onMounted } from 'vue'
import { withBase } from 'vitepress'

onMounted(() => {
  const target = withBase('/en/agent-integrations/14-openviking-desktop')
  window.location.replace(`${target}${window.location.search}${window.location.hash}`)
})
</script>
