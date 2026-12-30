---
'@openviking/react': patch
---

## en-US

FileBrowser and Console now label Compile schedules in UTC. Console uses UTC when a schedule card omits the time zone and keeps any explicit time zone. When entering a local schedule in FileBrowser, convert both the time and weekday to UTC.

## zh-CN

FileBrowser 和 Console 的 Compile 调度说明统一使用 UTC。Console 的计划卡片未指定时区时默认使用 UTC，已指定的时区保持不变。在 FileBrowser 中设置计划时，请将当地时间和星期一起换算为 UTC。
