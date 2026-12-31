---
description: 接入火山引擎或 BytePlus 托管 OpenViking 服务，或在自建服务端中配置火山方舟模型。
---

# 云服务接入

OpenViking 与云平台的配合方式分为两种：直接将客户端连接到**云托管 OpenViking 服务**（无需运行本地服务端），或在自建服务端中接入 **火山方舟（Volcengine Ark）** 作为 VLM 与 Embedding 模型提供方。

## 云托管 OpenViking 服务

### 火山引擎托管 OpenViking（中国大陆）

[火山引擎托管 OpenViking](https://www.volcengine.com/product/openviking-service?utm_source=opensource_docs&utm_medium=referral&utm_campaign=guides_03-deployment) 无需本地服务端与模型配置，开箱即用：

1. 在[火山引擎 OpenViking 控制台](https://console.volcengine.com/vikingdb/openviking/region:openviking+cn-beijing?utm_source=opensource_docs&utm_medium=referral&utm_campaign=guides_03-deployment)创建实例并获取 **OpenViking API Key**（地域、套餐与配额见[火山引擎官方服务文档](https://docs.volcengine.com/docs/84313/2374478)）。
2. **连接 `ov` CLI**：按 [CLI 入门](../../getting-started/cli.md) 安装 `ov`，运行 `ov config` 新增连接并选择 **OpenViking 托管服务** → **Volcengine**，保留向导端点、填写 API Key 并设为当前生效配置，随后执行 `ov health` 确认连通。
3. **连接编码 Agent**：Hermes 用户见 [Agent 框架集成](../../agents/overview.md)；其他受支持 Agent（Claude Code、Codex、Cursor 等）运行通用安装器（缺少 Node.js 时会[询问是否安装](../../agents/overview.md#missing-dependencies)），选择 **OpenViking 托管服务** → **Volcengine** 并填入 API Key（Windows 上改为在 PowerShell 中运行 `irm https://openviking.ai/install.ps1 | iex`）：

```bash
curl -fsSL https://openviking.ai/install | bash
```

安装器会更新共享的 `~/.openviking/ovcli.conf`，重启 Agent 前可用 `ov config show` 核对当前生效地址。

### BytePlus 托管 OpenViking（全球 / 亚太柔佛） {#byteplus}

[BytePlus](https://openviking.ai/byteplus?utm_source=opensource_docs&utm_medium=referral&utm_campaign=guides_27-byteplus-setup) 在亚太（柔佛）提供托管服务：

1. 在 [BytePlus OpenViking 控制台](https://console.byteplus.com/vikingdb/openviking/region:openviking+ap-southeast-1?utm_source=opensource_docs&utm_medium=referral&utm_campaign=guides_27-byteplus-setup)创建实例，并在**用户管理 → API Key** 创建 **OpenViking API Key**（与火山引擎的密钥不通用）。
2. **连接 `ov` CLI**：按 [CLI 入门](../../getting-started/cli.md) 安装 `ov`，运行 `ov config` 新增连接并选择 **OpenViking 托管服务** → **BytePlus**，保留向导端点、填写 API Key 并设为当前生效配置，随后执行 `ov health` 确认连通。
3. **连接编码 Agent**：Hermes 用户见 [Agent 框架集成](../../agents/overview.md)；其他受支持 Agent 运行通用安装器，选择 **OpenViking 托管服务** → **BytePlus** 并填入 API Key（Windows 上改为在 PowerShell 中运行 `irm https://openviking.ai/install.ps1 | iex`）：

```bash
curl -fsSL https://openviking.ai/install | bash
```

默认服务地址为 `https://api.vikingdb.ap-southeast-1.bytepluses.com/openviking`，选择 **BytePlus** 时自动填入；旧版客户端没有该选项，请选择**自定义**（安装器中为**自定义 URL**）并手填该地址。

## 火山方舟模型接入（自建服务）

自建 OpenViking 需要 VLM（内容理解、摘要、记忆提取）与 Embedding 模型（向量化与语义检索）。配置前请在[火山方舟模型管理页](https://console.volcengine.com/ark/region:ark+cn-beijing/model)开通模型，并在 [API Key 管理页](https://console.volcengine.com/ark/region:ark+cn-beijing/apiKey)创建 API Key（开通步骤与计费规则见[火山方舟 API 文档](https://www.volcengine.com/docs/82379)和[方舟价格说明](https://www.volcengine.com/product/ark)）。

### 方式一：通过 `openviking-server init` 浏览器授权配置

北京地域个人账号可直接通过浏览器授权完成配置，无需手动复制 API Key：

```bash
openviking-server init
# 或指定独立配置文件先隔离验证：
openviking-server init --config /tmp/openviking-volcengine-test/ov.conf
```

在交互菜单选择 **VolcEngine account setup（火山账号授权配置）** 并选定接入方式。向导会打开火山官方设备码授权页，自动获取项目（默认 `default`）下匹配的 API Key，并提供模型选择及可选的在线连通性验证。

| 接入方式 | 凭据来源 | API 路径 | 默认 Embedding 模型 | 默认 VLM 模型 |
| --- | --- | --- | --- | --- |
| Agent Plan 个人版 | 个人套餐专属 Key | `/api/plan/v3` | `doubao-embedding-vision` | `doubao-seed-2.1-lite` |
| Coding Plan 个人版 | 普通方舟 Key | `/api/coding/v3` | `doubao-embedding-vision` | `doubao-seed-2.1-lite` |
| 按量付费 | 普通方舟 Key | `/api/v3` | `doubao-embedding-vision-251215` | `doubao-seed-2-1-lite-260915` |

授权配置说明：

- Agent Plan 通过控制面 `ListAgentPlanVirtualModelID` 获取当前订阅档位的可用模型；Coding Plan 与按量付费查询对应端点的 `/models` 目录。目录可见不代表已开通，建议完成在线验证。
- 临时 OAuth/STS 凭据仅驻留在向导进程内，不读取或修改 `ArkCLI`、`ve CLI` 状态；选定的 API Key 会以 `0600` 权限写入 `ov.conf`。
- 企业席位或其他地域请使用下方的手动配置。

### 方式二：手动配置 `ov.conf`

将 `vlm` 与 `embedding` 配置段合并到 `~/.openviking/ov.conf`（保留原有的 `server`、`storage` 等配置）。此处的方舟 API Key 仅用于调用上游模型，与连接 OpenViking Server 的 User/Admin Key 相互独立。

```json
{
  "vlm": {
    "provider": "volcengine",
    "api_key": "your-ark-api-key",
    "model": "doubao-seed-2-1-lite-260915",
    "api_base": "https://ark.cn-beijing.volces.com/api/v3",
    "temperature": 0.1,
    "max_retries": 3
  },
  "embedding": {
    "dense": {
      "provider": "volcengine",
      "api_key": "your-ark-api-key",
      "model": "doubao-embedding-vision-251215",
      "api_base": "https://ark.cn-beijing.volces.com/api/v3",
      "dimension": 1024,
      "input": "multimodal"
    }
  }
}
```

关键字段说明（完整字段见[服务端配置](../../reference/config/server.md)）：

- `provider`：固定填 `"volcengine"`。
- `api_base`：北京地域默认为 `https://ark.cn-beijing.volces.com/api/v3`（订阅套餐对应 `/api/plan/v3` 或 `/api/coding/v3`，请求 `/api/v3` 会按量计费而不扣减套餐额度）；其他地域请从方舟控制台复制完整地址。BytePlus ModelArk 使用 `https://ark.ap-southeast.bytepluses.com/api/v3`（Coding Plan `/api/coding/v3`，模型 `skylark-embedding-vision-251215` / `seed-2-0-lite-260428`，套餐去日期后缀）。
- `model`：示例中的 `doubao-seed-2-1-lite-260915` 与 `doubao-embedding-vision-251215` 为按量付费参考版本（订阅套餐使用上表无日期后缀模型名），最新可用模型见[方舟模型发布记录](https://docs.volcengine.com/docs/ark/model-release-announcement?lang=zh)。
- `embedding.dense.dimension` 与 `input`：须与模型输出维度及输入模态（`"multimodal"` 或 `"text"`）一致，见[方舟向量化文档](https://docs.volcengine.com/docs/ark/vectorization?lang=zh)。对存量数据更换 Embedding 模型前需评估索引重建。

### 验证配置

```bash
openviking-server doctor
openviking-server
```

另开终端执行导入与语义检索（接口受理请求并不代表模型配置可用，必须等待后台任务执行完成）：

```bash
ov add-resource ./quickstart.md --to viking://resources/model-check --wait
ov find "谁负责备份流程？" --uri viking://resources/model-check
```

### 常见模型错误

| 报错 | 排查重点 |
| --- | --- |
| `Invalid API Key` | 检查是否复制了多余空格、Key 是否过期，或误填了 OpenViking 服务端密钥 |
| `Model not activated` | 在[方舟控制台](https://console.volcengine.com/ark/region:ark+cn-beijing/model)确认模型已开通、套餐权益及账户余额 |
| `Connection timeout` | 检查运行环境到 `api_base` 的外网连通性（尤其是海外主机），必要时在[服务端配置](../../reference/config/server.md)调整超时 |

如需将火山引擎或 BytePlus VikingDB 用作向量存储后端，请见[向量后端](../storage/vector-backends.md)。
