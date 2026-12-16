---
'@openviking/react': patch
---

## en-US

Report each failed ConsoleActivationPanel attempt once, even if a service reuses an error or rejects without a value. Notify the host again when a previous scope becomes ready after an intervening check. Use React 19 compatible hints and preview tabs, including keyboard access to the full Skill document URI.

## zh-CN

修复 ConsoleActivationPanel 在服务复用错误或失败时没有返回错误值的情况下漏报失败的问题。切换作用域后返回原作用域并重新就绪时，会再次通知宿主。文件预览页签和提示适配 React 19，键盘聚焦 Skill 详情链接时可查看完整文档 URI。
