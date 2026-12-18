---
'@openviking/react': minor
---

## en-US

Breaking change. Replace onUriChange and onRowSelect with onNavigate. Read intent.uri and handle reselect without changing routes. Pass a directory or snapshot to defaultExpansion and save selectedUri with the snapshot. Move previewSlots to slots. Use slots.connectAgent for a host drawer. Locate tree items by their row identity and data-entry-type. Use acl.deniedEntries for filtering and a readOnly predicate for Skill restrictions. Directory export now requires previewActions.exportPackEnabled.

Set the language with initI18n and request settings on OpenVikingProvider. Remove FileBrowser labels and requestOptions. Use slots.dashboard for a whole dashboard, or pass null to disable dashboards. Individual dashboard filters and embedded section overrides are removed. Use ExperienceDashboard directly for custom sections. Replace onPreviewError with the missing navigation intent only when handling a missing file. Other errors stay in the preview.

## zh-CN

破坏性更新。用 onNavigate 替换 onUriChange 和 onRowSelect，读取 intent.uri，重选时保留原路由。通过 defaultExpansion 传初始目录或快照，存储时附上 selectedUri。将 previewSlots 并入 slots，自管连接抽屉使用 slots.connectAgent。通过行标识和 data-entry-type 定位树项。使用 acl.deniedEntries 过滤目录，使用 readOnly 回调限制 Skill 编辑。目录导出需显式开启 previewActions.exportPackEnabled。

FileBrowser 撤回 labels、requestOptions、dashboardKinds、experienceDashboardSlots 和 onPreviewError。语言由 initI18n 统一配置，请求继承 OpenVikingProvider。通过 slots.dashboard 替换看板或传 null 全部关闭，撤回按种类过滤和内嵌分区覆盖。独立分区定制使用 ExperienceDashboard。受控文件不存在时处理 onNavigate 的 missing 分支，其他错误在预览中展示。
