---
'@openviking/react': patch
---

## en-US

Use an opaque theme surface for task notifications and a secondary surface for collapsed rear cards. Keep each rear layer's shadow outside its clipping window.

Space expanded task notification cards 10px apart and exclude collapsed footer margins from measured layer heights.

Render expanded shadows behind all card surfaces so they do not tint neighboring cards. Use the standard secondary button variant for non-primary notification actions.

Remove reserved footer space from every expanded card and align each close button with its title.

Dim the underlying Bot conversation with a theme surface veil and soften the expanded scroll area's edges so shadows fade smoothly.

## zh-CN

任务通知使用不透明的主题底色，折叠后的后层卡片使用次级底色。将后层投影放在裁切窗口外，完整显示堆叠投影。

展开后的任务通知卡片间距统一为 10px，修正层高计算包含底栏留白导致前几张卡片间距偏大的问题。

展开后将所有投影置于卡片底面后方，避免投影覆盖相邻卡片。通知中的次要操作统一使用标准次级按钮样式。

展开后移除所有卡片的底栏占位，关闭按钮与标题对齐。

展开时用主题蒙层淡化下方 Bot 对话，滚动区域边缘渐隐，让投影平滑过渡。
