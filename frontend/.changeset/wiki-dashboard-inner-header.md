---
'@openviking/react': patch
---

## en-US

Remove the Wiki dashboard's inner header so the conflict summary appears first.
`labels.title` now names the dashboard region for assistive technology, with a localized fallback for blank values. Hosts that need a visible title should render it outside the dashboard.

## zh-CN

移除 Wiki 看板内部的「生成效果」标题，直接展示冲突概览。
`labels.title` 现在用作看板区域的无障碍名称，留空时使用当前语言的默认名称。仍需可见标题的宿主可在看板组件外渲染标题。
