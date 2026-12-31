---
description: 使用 OpenViking 隐私配置管理版本化敏感凭据、在 Skill 与 Session 写入时自动脱敏为占位符、安全注入子进程以及扫描修复存量明文。
---

# 隐私脱敏与凭据管理

**隐私配置（Privacy）** 将 API Key、Token 等敏感值从 Skill、Session 与上下文正文中剥离出来：凭据按版本存放在用户私有的 `viking://~/privacy/{category}/{target_key}/` 空间，正文只保留规范占位符，需要时按权限还原或安全注入子进程。

底层匹配引擎与信封加密边界见[安全与隐私](../concepts/security-and-privacy.md)；完整 HTTP 接口见[隐私配置 API](../reference/api/privacy.md)。

> 隐私脱敏解决的是“正文不落明文、可按版本集中替换”的问题，**不等同于落盘加密**；如需存储层密文保护，请同时启用静态数据加密（见[加密与公网访问](../operate/security/encryption-and-proxy.md)）。

## 登记与管理版本化凭据

即使自动脱敏处于默认关闭（`mode=off`），也可以随时使用 `ov privacy` 管理凭据。每次 `upsert` 写入传入 `values` 的完整快照并生成新版本：

```bash
# 登记或更新个人凭据（支持 --field / --values-json / --values-file）
ov privacy upsert credential github-prod \
  --field api_key=ghp_example_token_123456 \
  --change-reason "rotate prod PAT"

# 树形查看目标与规范引用（不暴露明文）
ov privacy tree --category credential --references
ov privacy reference credential github-prod api_key

# 列出历史版本并按需回退激活（仅更新 OpenViking 存储，不会轮换外部服务密钥）
ov privacy versions credential github-prod
ov privacy activate credential github-prod 1
```

规范引用格式为 <code v-pre>{{ov_privacy:&lt;owner&gt;:viking://~/privacy/&lt;category&gt;/&lt;target_key&gt;#/values/&lt;field&gt;}}</code>。

## 解析值与安全运行子进程

- **显式解析单个字段**（不受 `mode` 和 `restore` 开关限制）：
  ```bash
  ov privacy resolve credential github-prod api_key
  ```
- **注入环境变量运行命令并自动脱敏输出**：`ov privacy run` 在子进程启动前解析引用，同时对子进程的 `stdout` / `stderr` 执行脱敏，防止密钥泄漏到终端或 Agent 对话上下文中（设置 `OPENVIKING_PRIVACY_RUN_STRICT=1` 可禁止命令行参数展开）：
  ```bash
  ov privacy run \
    --env GITHUB_TOKEN='{{ov_privacy:alice:viking://~/privacy/credential/github-prod#/values/api_key}}' \
    -- gh api user
  ```

## 开启自动脱敏与读取还原

自动脱敏默认关闭（`mode=off`），读取还原默认开启（`restore=true`）。可通过用户设置或服务端默认配置 `server.user_config_defaults.privacy` 按需开启：

| `mode` | 自动发现新敏感值 | 匹配已登记敏感值 |
| --- | --- | --- |
| `off`（默认） | 关闭 | 关闭 |
| `registered` | 关闭 | Skill、Session |
| `auto`（推荐） | Skill、Session | Skill、Session |
| `auto_strict` | Skill、Session | Skill、Session、普通文件写入、资源导入与默认读取 |

- 内置检测器覆盖常见云平台、模型商、代码托管前缀 Token、JWT、私钥与 OpenViking 自身密钥；无固定格式的密码或自定义密钥可登记到 `credential` 或通过 `custom_rules` 补充，特定值可用 `never_mask` 排除。
- 开启 `restore=true` 后，使用 `raw=true` 读取 Skill 或 Session 会在返回结果中按当前生效版本还原占位符（不改写底层文件）；指向其他用户或缺失值的占位符保持原样。

## 扫描与修复存量内容

开启隐私保护后，可扫描已有目录中是否残留已登记的敏感明文，并在确认无误后通过 `--fix` 原地替换为规范占位符：

```bash
# 仅扫描报告命中位置
ov privacy scan --uri viking://~/memories

# 将无歧义命中自动替换为规范占位符
ov privacy scan --uri viking://~/memories --fix
```

## 相关文档

- [安全与隐私](../concepts/security-and-privacy.md) — 脱敏匹配引擎、Skill/Session 还原链路与静态数据加密
- [隐私配置 API](../reference/api/privacy.md) — 版本管理、字段解析、存量扫描与封存接口
- [加密与公网访问](../operate/security/encryption-and-proxy.md) — 存储层信封加密与 KMS 配置
- [实时上下文](live-context.md) — MCP Header 与查询凭据自动提取至 Privacy 空间
