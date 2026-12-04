---
'@openviking/react': patch
---

## en-US

Load the Agent Connect catalog, icons and guides from the official OpenViking docs. Use the bundled catalog in the current language if the initial request fails at the network level or times out before receiving a response. Offer a retry for HTTP errors and invalid catalogs. Hosts with a Content Security Policy should allow `https://docs.openviking.net` in `connect-src` and `img-src`.

Add Qoder and CodeBuddy with one-click instructions for personal and team onboarding. The catalog also provides the installer command template and each agent's `--harness` value.

## zh-CN

从 OpenViking 官方文档站加载 Agent Connect 目录、图标和接入说明。首次请求在收到响应前遇到网络错误或超时，使用随包发布的同语言目录；遇到 HTTP 错误或无效目录时显示重试入口。启用内容安全策略的宿主需在 `connect-src` 和 `img-src` 中允许 `https://docs.openviking.net`。

新增 Qoder 和 CodeBuddy，支持一键复制个人版或团队版的完整接入指令。目录也配置安装命令模板和各 Agent 的 `--harness` 参数。
