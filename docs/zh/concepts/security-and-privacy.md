---
description: 理解 OpenViking 基于信封加密的静态数据加密、三层密钥架构，以及 Skill 与 Session 的隐私配置自动脱敏和读取还原机制。
---

# 安全与隐私

<script setup>
import EncryptionFlowDiagram from '../../.vitepress/theme/components/EncryptionFlowDiagram.vue'
import KeyHierarchyDiagram from '../../.vitepress/theme/components/KeyHierarchyDiagram.vue'
</script>

OpenViking 提供两层互补的数据保护机制：**静态数据加密（信封加密）** 负责在存储层按租户隔离并加密文件；**隐私配置与自动脱敏**负责将敏感凭据从 Skill 与 Session 正文中剥离为占位符，并按需在读取时还原。

## 静态数据加密

启用加密后，RAGFS 在文件落盘前执行加密、在授权读取时透明解密。客户端 API 保持不变：授权读取仍返回明文，密钥不可用或密文校验失败会返回错误，未携带加密头的历史明文文件仍可直接读取（不会自动迁移加密）。

### 三层密钥架构

OpenViking 采用三层信封加密（Envelope Encryption）体系：

<KeyHierarchyDiagram />

| 层级 | 作用域 | 作用 |
| --- | --- | --- |
| **Root Key（根密钥）** | 每实例 1 个 | 系统主密钥，用于派生全部账号密钥 |
| **Account Key（账号密钥）** | 每账号 1 个 | 由 Root Key 与 `account_id` 经 HKDF-SHA256 独立派生，实现租户密钥隔离 |
| **File Key（文件密钥）** | 每次写入 1 个 | 一次性随机 AES-256-GCM 密钥，加密文件内容后由 Account Key 封装 |

三种密钥提供方负责在启动时加载或解封 Root Key（日常文件读写不会调用 KMS 派生账号密钥）：

| 密钥提供方 | 适用场景 | Root Key 存储方式 |
| --- | --- | --- |
| `volcengine_kms` | 火山引擎云部署（生产推荐） | 经火山引擎 KMS 加密后存入本地 `key_file` |
| `local` | 开发环境、单节点部署 | 本地密钥文件（如 `~/.openviking/master.key`） |
| `vault` | 其他多云 / 自建 KMS | 经 HashiCorp Vault Transit 加密后存入 Vault KV |

密钥初始化命令与完整配置见[加密与公网代理指南](../operate/security/encryption-and-proxy.md)及[服务端配置](../reference/config/server.md)。

### 读写加密流程

启动阶段解封 Root Key 后，由 RAGFS `EncryptionWrappedFS` 透明处理受保护后端的文件读写：

<EncryptionFlowDiagram mode="write" />

1. 用 Root Key 与 `account_id` 经 HKDF-SHA256 派生 Account Key（运行时可内存缓存）。
2. 生成本次写入专属的随机 File Key 与 nonce。
3. 使用 File Key 对内容做 AES-256-GCM 加密，并用 Account Key 封装 File Key。
4. 按 `OVE1` 封装格式落盘（4 字节魔数 `OVE1`、1 字节版本 `0x01`、1 字节提供方标识、封装后的 File Key、nonce 与密文）。

<EncryptionFlowDiagram mode="read" />

读取时，以 `OVE1` 开头的文件会先由 Account Key 解封 File Key 再做认证解密；不带 `OVE1` 头的旧文件按明文返回。账号 A 的密钥无法解密账号 B 的密文。

### 加密边界与注意事项

- **仅覆盖已启用的文件后端**：不会自动加密独立向量库（向量记录可能包含摘要和记忆正文）、运行日志或导出的 OVPack 文件。
- **逐后端核查**：主备多写模式下的备份后端（backup）可单独关闭加密，部署时需逐一确认每个存储后端的加密配置。
- **不自动重加密存量明文**：开启加密仅保护后续写入，存量明文需单独迁移或重写。
- **纵深防御而非替代鉴权**：独立账号密钥用于补充租户访问控制，不能替代身份认证与存储权限管理。

## 隐私配置与自动脱敏

隐私配置将 API Key、Token 等敏感值从 Skill 和 Session 内容中分离出来：敏感值按版本保存在用户空间的隐私配置中，正文仅保留占位符，读取时按需还原。该机制**不等同于存储加密**，需要落盘加密时应与静态数据加密配合使用。

### 存储结构与版本语义

隐私配置位于用户空间内，按 `category`（`skill`、`session` 或 `credential`）和 `target_key`（技能名、会话 ID 或如 `github`/`database` 等凭据名）组织：

```text
viking://user/{user_id}/privacy/{category}/{target_key}/
├── .meta.json          # active_version、latest_version、labels
├── current.json        # 当前生效的完整 values 快照
└── history/
    ├── version_1.json
    └── version_2.json
```

- **`upsert` 语义**：每次写入以传入的 `values` 作为**完整快照**（非局部补丁，省略的旧键不会保留在新版本中）。若 `values` 与当前版本完全一致则不新建版本；有变化则新建并立即激活。
- **`activate` 语义**：将指定历史版本写回 `current.json` 并更新 `active_version`。该操作仅切换 OpenViking 使用的值，不会轮换或撤销外部服务中的密钥。

### 脱敏模式与敏感值识别

自动脱敏默认关闭（`mode=off`），占位符还原默认开启（`restore=true`）。可通过用户设置（settings）配置 `privacy`，或通过 `server.user_config_defaults.privacy` 指定全局默认值（用户级设置优先）：

| `mode` | 自动发现新敏感值的范围 | 匹配已登记敏感值的范围 |
| --- | --- | --- |
| `off`（默认） | 关闭 | 关闭 |
| `registered` | 关闭 | Skill、Session |
| `auto`（推荐） | Skill、Session | Skill、Session |
| `auto_strict` | Skill、Session | Skill、Session、普通文件写入、资源导入与默认读取 |

关键识别与匹配规则：

- **`restore` 独立生效**：开启时，对 Skill 和 Session 传入 `raw=true` 读取会尝试还原占位符（`ov privacy resolve` 不受 `mode` 和 `restore` 限制）。
- **内置与自定义检测器**：内置凭据格式检测器覆盖 OpenViking 自身密钥（User Key、`ovrk_` Root Key、`ovgw_`/`ovgm_` 网关密钥、OAuth Token）、火山引擎与方舟密钥、JWT、私钥以及源自 [Betterleaks](https://github.com/betterleaks/betterleaks) 规则集的常见云平台/模型商/代码托管前缀 Token。无固定格式凭据（密码、无 `ovrk_` 前缀的旧 Root Key、无前缀密钥）不会被自动发现，需登记到 `credential` 或通过 `custom_rules` 添加规则；特定值可通过 `never_mask` 排除。
- **匹配引擎（`PrivacySanitizer`）**：不凭字段名猜测敏感性；只有当前生效（active）且长度不少于 6 个 Unicode 字符的字符串值会参与全文子串替换（更短的值仍可保存并显式调用 `resolve` 读取）。个人 `credential` 优先于当前 Skill/Session 中符合凭据格式的值；匹配遵循词边界规则（ASCII 字符紧贴中文等文字时仍视作独立词），底层基于 RAGFS 的 Rust Aho-Corasick 实现并在 PyO3 扫描时释放 GIL，按用户缓存匹配表（本地变更立即失效，多 Worker 间的同步以 3,600 秒 TTL 兜底）。

### Skill 与 Session 的脱敏与还原链路

| 对象 | 写入脱敏链路 | 读取还原链路（`raw=true` 且 `restore=true`） |
| --- | --- | --- |
| **Skill**（`add_skill`） | 仅扫描 `SKILL.md` 正文（默认规则检测，可设 `OPENVIKING_SKILL_PRIVACY_EXTRACTION_METHOD=vlm` 切换为模型抽取），保留 `name`/`description` 元数据，不会扫描附带的其他附件文件；命中片段替换为 <code>&#123;&#123;ov_privacy:skill:&#123;skill_name&#125;:&#123;field_name&#125;&#125;&#125;</code>。更新技能时会合并新发现的字段，并保留原有字段与历史版本。 | 按路径后缀 `/skills/{name}/SKILL.md` 匹配。已存在且非空的值会直接替换；当该技能存在 `current` 配置且出现未解析占位符或未被正文引用的配置项时，在末尾追加 `[Privacy Config Notice]`（`Missing config` / `Configured but not referenced in content`）。 |
| **Session**（`add_message`） | 在工具输出外置和消息落盘前，扫描 `TextPart`、`ContextPart` 摘要以及 `ToolPart` 输入输出中的嵌套字符串。优先替换为已登记的个人 `credential` 占位符（如 <code>&#123;&#123;ov_privacy:alice:viking://~/privacy/credential/github#/values/pat&#125;&#125;</code>），否则替换为 <code>&#123;&#123;ov_privacy:session:&#123;session_id&#125;:&#123;field_name&#125;&#125;&#125;</code>。 | 匹配 `messages.jsonl`、`history/archive_*/messages.jsonl` 与 `tool-results/{id}/output.txt`。当占位符完整占据工具输入的整个字段值时，按原始 JSON 类型还原；缺失值、指向其他用户或跨会话的占位符保持原样。 |

读取还原仅作用于返回结果，不改写存储文件。由于占位符动态指向 `current.json`，轮换字段值或切换历史版本后，后续读取历史记录也会即时应用最新生效值。

## 相关文档

- [加密与公网代理指南](../operate/security/encryption-and-proxy.md) — 火山引擎 KMS、Local 与 Vault 配置步骤
- [多租户与访问控制](multi-tenant-and-access.md) — 账号、用户与 ACL 隔离模型
- [管理与 ACL API](../reference/api/privacy.md) — 隐私配置与用户设置接口
- [架构与存储](architecture.md) — 双层 RAGFS 与向量存储边界
