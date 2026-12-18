---
'@openviking/react': minor
---

## en-US

Remove the six authentication components and the standalone file action bar, including their style entries. Use your app's authentication flow and configure `agentConnect` and `renderImportResources` on `FileBrowser`. Import `FileBrowserActionBarLabels` from the file-browser module. Use the scope-cascade subpath for `ScopeCascade`. Directory tours, selection guides, their assets and their analytics and monitoring events have been removed. Keep onboarding in the host and use the FileTree handle to locate rows.

## zh-CN

移除六个认证组件、独立文件操作栏及相应样式入口。认证由应用承接，文件操作栏通过 `FileBrowser` 的 `agentConnect` 和 `renderImportResources` 配置。`FileBrowserActionBarLabels` 改从 file-browser 区块导入。`ScopeCascade` 改从级联选择子路径导入。移除目录引导、选择引导、配套资源和相关埋点及监控事件。由宿主管理引导，通过 FileTree 句柄定位行。
