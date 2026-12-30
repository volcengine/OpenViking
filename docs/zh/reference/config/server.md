---
description: OpenViking 服务端配置（ov.conf）的最小示例、各模块 JSON 配置与分组字段列表参考。
---

# 服务端配置（`ov.conf`）

OpenViking 服务端在启动时读取 JSON 配置文件 `ov.conf`。首次配置推荐运行 `openviking-server init`，保存后运行 `openviking-server doctor` 校验环境与模型连通性。

```bash
# 查找顺序：--config → OPENVIKING_CONFIG_FILE → ~/.openviking/ov.conf → /etc/openviking/ov.conf
export OPENVIKING_CONFIG_FILE=/path/to/ov.conf
openviking-server --config /path/to/ov.conf
```

- **环境变量**：`${NAME}` 在加载时替换为进程环境变量值，缺失时中止启动并仅提示变量名与键路径；`$NAME` 与 `${NAME:-default}` 原样保留。
- **修改生效**：`ov.conf` 仅在启动时读取；单 worker 服务支持在 Studio「服务端配置」点击**保存并重启**（含 `${NAME}`/`%VAR%` 时切文件模式编辑），多 worker 需通过部署平台重启。未知字段打印 `WARNING` 并忽略，**`gateway` 段除外**（校验失败）。
- **完整 JSON Schema**：[`ov.conf.schema.json`](/schemas/ov.conf.schema.json)（由 Pydantic 自动导出并受 CI 校验，可在编辑器 `json.schemas` 中关联获取补全）。

## 最小示例

启动前请在[火山方舟模型管理页](https://console.volcengine.com/ark/region:ark+cn-beijing/model)开通模型并在 [API Key 管理页](https://console.volcengine.com/ark/region:ark+cn-beijing/apiKey)创建密钥（各套餐端点、默认模型与浏览器授权见[云服务接入](../../operate/deployment/cloud-providers.md)）：

```json
{
  "service_name": "openviking-server",
  "embedding": {
    "dense": {
      "provider": "volcengine",
      "model": "doubao-embedding-vision-251215",
      "api_base": "https://ark.cn-beijing.volces.com/api/v3",
      "api_key": "${ARK_API_KEY}",
      "dimension": 1024,
      "input": "multimodal"
    }
  },
  "vlm": {
    "provider": "volcengine",
    "model": "doubao-seed-2-1-lite-260915",
    "api_base": "https://ark.cn-beijing.volces.com/api/v3",
    "api_key": "${ARK_API_KEY}",
    "thinking": false
  },
  "storage": { "workspace": "./data" },
  "server": { "host": "127.0.0.1", "port": 1933 }
}
```

## 模型配置（`embedding` / `vlm` / `query_planner` / `rerank`）

四个模型段各自独立校验，未配置 `query_planner` 时回退 `vlm`，配置有效凭据即自动启用 `rerank`：

```json
{
  "embedding": {
    "dense": {
      "provider": "volcengine",
      "model": "doubao-embedding-vision-251215",
      "api_base": "https://ark.cn-beijing.volces.com/api/v3",
      "api_key": "${ARK_API_KEY}",
      "dimension": 1024,
      "input": "multimodal"
    }
  },
  "vlm": {
    "provider": "volcengine",
    "model": "doubao-seed-2-1-lite-260915",
    "api_base": "https://ark.cn-beijing.volces.com/api/v3",
    "api_key": "${ARK_API_KEY}",
    "temperature": 0,
    "max_retries": 3,
    "thinking": false
  },
  "query_planner": {
    "provider": "volcengine",
    "model": "doubao-seed-2-1-lite-260915",
    "api_base": "https://ark.cn-beijing.volces.com/api/v3",
    "api_key": "${ARK_API_KEY}",
    "thinking": false
  },
  "rerank": {
    "provider": "vikingdb",
    "ak": "${VOLCENGINE_AK}",
    "sk": "${VOLCENGINE_SK}",
    "host": "api-vikingdb.vikingdb.cn-beijing.volces.com",
    "model_name": "doubao-seed-rerank",
    "model_version": "251028",
    "threshold": 0.1,
    "max_input_tokens": 0
  }
}
```

<table class="ov-grouped-table">
  <thead>
    <tr><th>模块</th><th>配置项</th><th>默认值</th><th>说明</th></tr>
  </thead>
  <tbody>
    <tr>
      <td class="ov-group" rowspan="5"><code>embedding</code></td>
      <td class="ov-key"><code>max_concurrent</code></td>
      <td class="ov-def"><code>10</code></td>
      <td>入库文档向量化最大并发（查询向量化不受限）</td>
    </tr>
    <tr>
      <td class="ov-key"><code>max_retries</code></td>
      <td class="ov-def"><code>3</code></td>
      <td>瞬态重试次数（<code>429</code> 退避 <code>5s</code>–<code>120s</code>，其他 <code>0.5s</code>–<code>8s</code>）</td>
    </tr>
    <tr>
      <td class="ov-key"><code>text_source</code></td>
      <td class="ov-def"><code>"content_only"</code></td>
      <td>原文优先或 <code>"summary_first"</code>（摘要优先）</td>
    </tr>
    <tr>
      <td class="ov-key"><code>max_input_tokens</code></td>
      <td class="ov-def"><code>4096</code></td>
      <td>原文向量化估算 token 上限</td>
    </tr>
    <tr>
      <td class="ov-key"><code>circuit_breaker</code></td>
      <td class="ov-def"><code>5 / 60s / 600s</code></td>
      <td>连续失败阈值、半开探测基础间隔与最大退避间隔</td>
    </tr>
    <tr>
      <td class="ov-group" rowspan="5"><code>embedding.&lt;ch&gt;</code><br><small>dense / sparse / hybrid</small></td>
      <td class="ov-key"><code>provider</code></td>
      <td class="ov-def"><code>"local"</code></td>
      <td><code>volcengine</code>、<code>vikingdb</code>、<code>openai</code>、<code>azure</code>、<code>gemini</code>、<code>ollama</code>、<code>jina</code>、<code>voyage</code>、<code>local</code> 等（仅前两者支持 <code>sparse</code>/<code>hybrid</code>）</td>
    </tr>
    <tr>
      <td class="ov-key"><code>model</code> / <code>api_base</code> / <code>api_key</code></td>
      <td class="ov-def">—</td>
      <td>模型名、端点与密钥（<code>vikingdb</code> 使用 <code>ak</code>、<code>sk</code>、<code>region</code>）</td>
    </tr>
    <tr>
      <td class="ov-key"><code>dimension</code></td>
      <td class="ov-def">模型默认</td>
      <td>向量维度，须与模型及集合一致（<code>local</code> 固定 <code>512</code>）</td>
    </tr>
    <tr>
      <td class="ov-key"><code>input</code> / <code>batch_size</code></td>
      <td class="ov-def"><code>"text"</code></td>
      <td><code>"multimodal"</code> 支持图文与以图搜图；单次批大小</td>
    </tr>
    <tr>
      <td class="ov-key"><code>credentials</code></td>
      <td class="ov-def"><code>[]</code></td>
      <td>有序主备凭据数组（索引 <code>0</code> 最高优先；支持 <code>encoding_format</code>、<code>extra_body</code>）</td>
    </tr>
    <tr>
      <td class="ov-group" rowspan="8"><code>vlm</code><br><code>query_planner</code></td>
      <td class="ov-key"><code>provider</code></td>
      <td class="ov-def">—</td>
      <td><code>volcengine</code>、<code>openai</code>、<code>openai-codex</code>、<code>kimi</code>、<code>glm</code>、<code>litellm</code></td>
    </tr>
    <tr>
      <td class="ov-key"><code>thinking</code></td>
      <td class="ov-def"><code>false</code></td>
      <td>火山方舟思考模式开关</td>
    </tr>
    <tr>
      <td class="ov-key"><code>temperature</code></td>
      <td class="ov-def"><code>null</code></td>
      <td>采样温度（<code>null</code> 不传该字段，沿用服务端默认）</td>
    </tr>
    <tr>
      <td class="ov-key"><code>reasoning_effort</code></td>
      <td class="ov-def">未设</td>
      <td><code>openai</code>、<code>azure</code>、<code>kimi</code>、<code>glm</code>、<code>openai-codex</code> 推理强度</td>
    </tr>
    <tr>
      <td class="ov-key"><code>max_concurrent</code> / <code>max_retries</code></td>
      <td class="ov-def"><code>32</code> / <code>3</code></td>
      <td>最大并发与瞬态错误重试次数（<code>0</code> 关闭）</td>
    </tr>
    <tr>
      <td class="ov-key"><code>timeout</code> / <code>keepalive_expiry</code></td>
      <td class="ov-def"><code>600s</code> / 默认</td>
      <td>单次请求超时；OpenAI 兼容空闲保活（<code>0</code> 关闭复用）</td>
    </tr>
    <tr>
      <td class="ov-key"><code>credentials</code> / <code>backup</code></td>
      <td class="ov-def"><code>[]</code> / <code>null</code></td>
      <td>有序主备凭据（回切 <code>600s</code> / <code>50</code> 次）；单层备用 VLM</td>
    </tr>
    <tr>
      <td class="ov-key"><code>media.*</code></td>
      <td class="ov-def"><code>enabled: false</code></td>
      <td>音视频理解：<code>max_concurrent: 2</code>、<code>video_fps: 1.0</code>（<code>0.2</code>–<code>5.0</code>）、<code>file_processing_timeout: 1800</code></td>
    </tr>
    <tr>
      <td class="ov-group" rowspan="5"><code>rerank</code></td>
      <td class="ov-key"><code>provider</code></td>
      <td class="ov-def">自动推断</td>
      <td><code>vikingdb</code>、<code>openai</code>、<code>cohere</code>、<code>litellm</code>、<code>jev</code>（不支持 <code>credentials</code> 与 <code>max_retries</code>）</td>
    </tr>
    <tr>
      <td class="ov-key"><code>ak</code> / <code>sk</code> / <code>region</code> / <code>host</code></td>
      <td class="ov-def"><code>cn-beijing</code></td>
      <td>VikingDB 鉴权与数据面地址（BytePlus 设 <code>ap-southeast-1</code> 及对应 host）</td>
    </tr>
    <tr>
      <td class="ov-key"><code>model_name</code> / <code>model_version</code></td>
      <td class="ov-def"><code>doubao-seed-rerank</code></td>
      <td>VikingDB Rerank 模型与版本（默认 <code>251028</code>）；其他用 <code>api_key</code> / <code>api_base</code> / <code>model</code></td>
    </tr>
    <tr>
      <td class="ov-key"><code>threshold</code></td>
      <td class="ov-def"><code>0.1</code></td>
      <td>最低重排分（<code>0.0</code>–<code>1.0</code>，仅过滤重排分；请求级 <code>score_threshold</code> 优先）</td>
    </tr>
    <tr>
      <td class="ov-key"><code>max_input_tokens</code> / <code>timeout</code></td>
      <td class="ov-def"><code>0</code> / <code>30s</code></td>
      <td>每对 query-doc 最大估算 token（<code>0</code> 不截断）；单次请求超时；Jev 另支持 <code>api_url</code> / <code>mode</code></td>
    </tr>
  </tbody>
</table>

**主备凭据故障转移示例（`credentials`）：**

```json
{
  "vlm": {
    "provider": "volcengine",
    "model": "doubao-seed-2-1-lite-260915",
    "api_base": "https://ark.cn-beijing.volces.com/api/v3",
    "credentials": [
      { "id": "primary", "api_key": "${ARK_API_KEY_PRIMARY}" },
      { "id": "backup", "api_key": "${ARK_API_KEY_BACKUP}" }
    ]
  }
}
```

<details>
<summary><b>其他模型提供商速查（OpenAI、Azure、Codex、Gemini、Kimi、GLM、Ollama 等）</b></summary>

| 用途 | `provider` | `api_base` / 鉴权 | 示例 `model` | 关键附加项 |
|---|---|---|---|---|
| Embedding | `vikingdb` | `ak`、`sk`、`region: "cn-beijing"` | `bge_large_zh` | 维度 `1024` |
| Embedding | `openai` / `azure` | `https://api.openai.com/v1` / Azure 端点 | `text-embedding-3-small` | `encoding_format: "float"`、`extra_body` |
| Embedding | `gemini` / `ollama` / `jina` / `voyage` | 对应 `api_key`（Ollama `http://127.0.0.1:11434/v1`） | `gemini-embedding-2` / `nomic-embed-text` | Gemini 配 `query_param`/`document_param` |
| Embedding | `local` | 需 `pip install "openviking[local-embed]"` | `bge-small-zh-v1.5-f16` | 固定维度 `512` |
| VLM | `openai` / `openai-codex` | `https://api.openai.com/v1` 或 Codex OAuth | `gpt-5.4` / `gpt-5.6-terra` | `reasoning_effort`；Codex OAuth 免 `api_key` |
| VLM | `kimi` / `glm` / `litellm`（Ollama） | 对应订阅端点或 `http://127.0.0.1:11434` | `kimi-code` / `glm-5v-turbo` / `ollama/llama3.1` | Ollama 设 `extra_request_body: {"think": false}` |
| Rerank | `openai` / `cohere` / `litellm` / `jev` | 对应 `api_key`（`openai` 另必填 `api_base`） | 按服务商填写 | `jev` 支持 `api_url`、`mode: "noul"\|"choice"` |

其余兼容提供商（`dashscope`、`minimax`、`cohere`、`litellm`）按对应 `provider` 与凭据填入即可；BytePlus ModelArk / VikingDB 端点见[云服务接入](../../operate/deployment/cloud-providers.md)。

</details>

## 存储与缓存（`storage` / `cache`）

实时上下文挂载记录仅在 `storage.meta_store.provider=http` 时通过 HTTP Metastore 保存。未配置或使用其他 provider 时，仍使用工作区的 `_system/live_context/live_context_nodes.db`，首次挂载时建库。

默认本地部署使用 `local` 文件/向量存储，并通过统一的 `storage.meta_store`（`sqlite`）托管 Account / Task / Watch / Compile 四类元数据（配置 `meta_store` 后无需再单独配置各独立 Store）：

```json
{
  "storage": {
    "workspace": "./data",
    "agfs": { "backend": "local" },
    "vectordb": { "backend": "local", "name": "context" },
    "meta_store": {
      "provider": "sqlite",
      "params": {
        "encryption_key": "${OV_META_ENCRYPTION_KEY}",
        "busy_timeout_ms": 5000
      }
    }
  }
}
```

<table class="ov-grouped-table">
  <thead>
    <tr><th>模块</th><th>配置项</th><th>默认值</th><th>说明</th></tr>
  </thead>
  <tbody>
    <tr>
      <td class="ov-group"><code>storage</code></td>
      <td class="ov-key"><code>workspace</code></td>
      <td class="ov-def"><code>"./data"</code></td>
      <td>本地数据根目录</td>
    </tr>
    <tr>
      <td class="ov-group" rowspan="9"><code>storage.agfs</code></td>
      <td class="ov-key"><code>backend</code></td>
      <td class="ov-def"><code>"local"</code></td>
      <td><code>"local"</code>、<code>"local_to_nas"</code>（NAS 并行 grep）、<code>"s3"</code>、<code>"memory"</code></td>
    </tr>
    <tr>
      <td class="ov-key"><code>grep_respect_ignore_files</code></td>
      <td class="ov-def"><code>true</code></td>
      <td>普通 LocalFS grep 是否读取忽略规则。<code>local</code> 和 <code>local_to_nas</code> 默认都遵守忽略规则，<code>null</code> 按 <code>true</code> 处理。显式设为 <code>false</code> 时跳过探测，被 <code>.ignore</code>、<code>.gitignore</code> 或 Git exclude 规则排除的文件会进入搜索范围。隐藏文件过滤、搜索范围、深度限制和权限检查继续生效。</td>
    </tr>
    <tr>
      <td class="ov-key"><code>content_cache</code></td>
      <td class="ov-def"><code>enabled: false</code></td>
      <td>可选的按 <code>VikingFS</code> 实例隔离的文本正文 LRU+TTL 缓存（<code>ttl_seconds: 600</code>、<code>max_entries: 4096</code>、<code>max_entry_bytes: 262144</code>）；仅限单进程/单写者，不缓存 ACL/账号校验结果，<code>with_meta</code> 与 <code>max_bytes</code> 始终绕过</td>
    </tr>
    <tr>
      <td class="ov-key"><code>s3.*</code></td>
      <td class="ov-def">—</td>
      <td><code>bucket</code>、<code>region</code>、<code>endpoint</code>、<code>access_key</code>/<code>secret_key</code>；火山引擎 TOS 设 <code>use_path_style: false</code>、<code>directory_marker_mode: "nonempty"</code>；多进程设 <code>cache_enabled: false</code></td>
    </tr>
    <tr>
      <td class="ov-key"><code>cachefs</code></td>
      <td class="ov-def"><code>backend: "local"</code></td>
      <td>查询缓存层，设 <code>backend: "cache"</code> 复用共享 Redis</td>
    </tr>
    <tr>
      <td class="ov-key"><code>coordination</code></td>
      <td class="ov-def"><code>"memory"</code></td>
      <td>Watch 选主与版本号协调：<code>"memory"</code>、<code>"sqlite"</code>（禁放 NFS）、<code>"cache"</code>（多节点必填）</td>
    </tr>
    <tr>
      <td class="ov-key"><code>pathlock</code></td>
      <td class="ov-def"><code>"filesystem"</code></td>
      <td>路径锁：<code>"filesystem"</code>、<code>"sqlite"</code>（禁放 NFS）、<code>"postgres"</code>（<code>postgres_dsn_env</code>）、<code>"cache"</code>（<code>lock_expire_secs: 30.0</code>）</td>
    </tr>
    <tr>
      <td class="ov-key"><code>queuefs</code></td>
      <td class="ov-def"><code>"sqlite"</code></td>
      <td>任务队列：<code>"sqlite"</code>、<code>"cache"</code>、<code>"postgres"</code>（<code>postgres_dsn_env</code>、<code>postgres_lease_seconds: 60</code>），<code>mode: "shared"</code></td>
    </tr>
    <tr>
      <td class="ov-key"><code>backups</code></td>
      <td class="ov-def"><code>null</code></td>
      <td>V2 异步主备多写配置（<code>initial_partitions: 16</code>、<code>items[]</code>）</td>
    </tr>
    <tr>
      <td class="ov-group" rowspan="4"><code>storage.vectordb</code></td>
      <td class="ov-key"><code>backend</code></td>
      <td class="ov-def"><code>"local"</code></td>
      <td><code>local</code>、<code>volcengine</code>、<code>vikingdb</code>、<code>pgvector</code>、<code>cuvs</code>、<code>http</code>、<code>opengauss</code>（生产推荐火山引擎 VikingDB）</td>
    </tr>
    <tr>
      <td class="ov-key"><code>name</code> / <code>project</code></td>
      <td class="ov-def"><code>"context"</code> / <code>"default"</code></td>
      <td>集合名称与项目名称</td>
    </tr>
    <tr>
      <td class="ov-key"><code>distance_metric</code> / <code>dimension</code></td>
      <td class="ov-def"><code>"cosine"</code> / 自动</td>
      <td>距离度量（<code>cosine</code>/<code>l2</code>/<code>ip</code>）与向量维度（默认跟随 Embedding）</td>
    </tr>
    <tr>
      <td class="ov-key"><code>sparse_weight</code> / <code>enable_path_glob</code></td>
      <td class="ov-def"><code>0.0</code> / 后端默认</td>
      <td>稀疏权重（<code>&gt; 0</code> 启用混合检索）；远端 <code>path_glob</code>（VikingDB 默认开启）</td>
    </tr>
    <tr>
      <td class="ov-group" rowspan="2"><code>storage.meta_store</code></td>
      <td class="ov-key"><code>provider</code></td>
      <td class="ov-def">推荐 <code>"sqlite"</code></td>
      <td>统一托管 Account / Task / Watch / Compile，支持 <code>"sqlite"</code>、<code>"http"</code>、<code>"mysql"</code>、<code>"postgres"</code> 与 <code>"file"</code>（<code>"file"</code> 已弃用；启用后不可再配独立 Store）</td>
    </tr>
    <tr>
      <td class="ov-key"><code>params</code></td>
      <td class="ov-def">—</td>
      <td>非 <code>file</code> 必填 32 字节 base64 <code>encryption_key</code>；<code>sqlite</code> 可选 <code>busy_timeout_ms: 5000</code>；<code>http</code> 另配 <code>base_url</code>、<code>token</code>；SQL 后端放连接/TLS 参数及 <code>account</code> / <code>task.table</code> / <code>watch.table</code> / <code>compile.table</code>。每个 Store 连接池的 <code>maxsize</code> 默认 PostgreSQL 为 <code>32</code>、MySQL 为 <code>10</code>（HTTP/MySQL/PG 启用 Watch 调度须显式配 <code>agfs.coordination</code>）</td>
    </tr>
    <tr>
      <td class="ov-group"><code>storage.*_store</code></td>
      <td class="ov-key"><code>task</code> / <code>compile</code> / <code>watch</code></td>
      <td class="ov-def">已弃用</td>
      <td>将在下一版本移除，请迁移至 <code>storage.meta_store</code>（SQL 见 <code>openviking/service/sql/</code>；File 数据迁移见仓库 <code>scripts/maintenance/meta_store/README.md</code>）</td>
    </tr>
    <tr>
      <td class="ov-group" rowspan="3"><code>cache.instances</code><br><small>须含 default</small></td>
      <td class="ov-key"><code>provider</code></td>
      <td class="ov-def">—</td>
      <td><code>"redis"</code> 或 <code>"dynamic"</code>（<code>pathlock</code> / <code>expiry</code> / <code>redis_mysql</code> / <code>redis_postgres</code> 仅支持 <code>"redis"</code>）</td>
    </tr>
    <tr>
      <td class="ov-key"><code>params.mode</code> / <code>endpoints</code></td>
      <td class="ov-def"><code>"standalone"</code></td>
      <td><code>standalone</code> / <code>cluster</code> / <code>sentinel</code>；<code>redis://</code> 或 TLS <code>rediss://</code> 地址列表</td>
    </tr>
    <tr>
      <td class="ov-key"><code>params</code> 超时与 TTL</td>
      <td class="ov-def"><code>5000ms</code> / <code>300s</code></td>
      <td><code>password_env</code>、<code>pool_size: 32</code>、<code>command_timeout_ms &gt; 0</code>、<code>default_ttl_seconds</code>（供 <code>expiry</code> 须设 <code>0</code>）</td>
    </tr>
  </tbody>
</table>

> 向量后端完整示例（火山引擎 VikingDB、BytePlus VikingDB、`pgvector`、`cuVS`）见[向量后端](../../operate/storage/vector-backends.md)；V2 多写、Redis 缓存与 PostgreSQL PathLock / QueueFS 详见[存储、缓存与队列](../../operate/storage/storage-and-cache.md)。

## HTTP 服务、角色与默认策略（`server`）

```json
{
  "server": {
    "host": "0.0.0.0",
    "port": 1933,
    "workers": 1,
    "roles": ["api", "queue_worker", "scheduler"],
    "auth_mode": "api_key",
    "root_api_key": "${OV_ROOT_API_KEY}",
    "public_base_url": "https://ov.your-domain.com",
    "cors_origins": ["*"],
    "temp_upload": { "default_mode": "local" },
    "user_config_defaults": {
      "privacy": { "mode": "off", "restore": true },
      "auto_commit_policy": {
        "pending_token_threshold": 150000,
        "message_count_threshold": 100,
        "idle_timeout_seconds": 86400,
        "keep_recent_count": 0
      }
    },
    "tool_output_externalization": {
      "enabled": true,
      "threshold_chars": 20000,
      "preview_chars": 2000,
      "failure_mode": "preserve_raw"
    }
  }
}
```

<table class="ov-grouped-table">
  <thead>
    <tr><th>分组</th><th>配置项</th><th>默认值</th><th>说明</th></tr>
  </thead>
  <tbody>
    <tr>
      <td class="ov-group" rowspan="4">监听与角色</td>
      <td class="ov-key"><code>host</code> / <code>port</code></td>
      <td class="ov-def"><code>127.0.0.1:1933</code></td>
      <td>HTTP 监听地址与端口</td>
    </tr>
    <tr>
      <td class="ov-key"><code>workers</code></td>
      <td class="ov-def"><code>1</code></td>
      <td>Uvicorn worker 数（各 worker 加载相同 <code>roles</code>）</td>
    </tr>
    <tr>
      <td class="ov-key"><code>roles</code></td>
      <td class="ov-def">全部三角色</td>
      <td><code>api</code>、<code>queue_worker</code>、<code>scheduler</code>（可用 <code>--roles</code> 拆分；OAuth 与内嵌网关须同进程）</td>
    </tr>
    <tr>
      <td class="ov-key"><code>executor_threads</code> / <code>timeout_keep_alive</code></td>
      <td class="ov-def"><code>64</code> / <code>5s</code></td>
      <td>asyncio 线程池上限；空闲 keep-alive（应高于上游 LB 超时）</td>
    </tr>
    <tr>
      <td class="ov-group" rowspan="4">鉴权与公网</td>
      <td class="ov-key"><code>auth_mode</code> / <code>root_api_key</code></td>
      <td class="ov-def">自动 / <code>null</code></td>
      <td><code>"dev"</code>、<code>"api_key"</code>、<code>"trusted"</code>、<code>"oidc"</code>、<code>"ldap"</code></td>
    </tr>
    <tr>
      <td class="ov-key"><code>public_base_url</code> / <code>upload_signed_ttl_seconds</code></td>
      <td class="ov-def"><code>null</code> / <code>600s</code></td>
      <td>MCP 对外基准 URL（<code>OPENVIKING_PUBLIC_BASE_URL</code> 优先）与签名有效期</td>
    </tr>
    <tr>
      <td class="ov-key"><code>temp_upload.default_mode</code></td>
      <td class="ov-def"><code>"local"</code></td>
      <td>多副本须设 <code>"shared"</code>（上限 <code>512 MiB</code>，默认保留 <code>2 d</code>，按日桶清理）</td>
    </tr>
    <tr>
      <td class="ov-key"><code>cors_origins</code> / <code>with_bot</code></td>
      <td class="ov-def"><code>["*"]</code> / <code>false</code></td>
      <td>允许跨域来源；启用托管 VikingBot 代理（<code>bot_api_url</code> 默认 <code>18790</code>）</td>
    </tr>
    <tr>
      <td class="ov-group" rowspan="3">账号与用户默认</td>
      <td class="ov-key"><code>account_store</code></td>
      <td class="ov-def">由 <code>meta_store</code> 托管</td>
      <td>后端入口已弃用，请迁至 <code>storage.meta_store</code>；账号策略保留 <code>bootstrap_default_account</code> 与 <code>params.read_only</code>（仅 File/HTTP 支持只读）</td>
    </tr>
    <tr>
      <td class="ov-key"><code>user_config_defaults</code></td>
      <td class="ov-def">内置默认</td>
      <td>部署级默认项：<code>add_targets.{resource_uri, skill_uri}</code>、<code>memory_policy</code>、<code>privacy.{mode, restore}</code></td>
    </tr>
    <tr>
      <td class="ov-key"><code>auto_commit_policy</code></td>
      <td class="ov-def"><code>150k / 100 / 86400s</code></td>
      <td><code>pending_token_threshold</code>、<code>message_count_threshold</code>、<code>idle_timeout_seconds</code>（<code>0</code> 或 <code>300</code>–<code>604800</code>）、<code>keep_recent_count</code>、<code>min_commit_interval_seconds</code></td>
    </tr>
    <tr>
      <td class="ov-group" rowspan="4">运行与观测</td>
      <td class="ov-key"><code>tool_output_externalization</code></td>
      <td class="ov-def"><code>enabled: true</code></td>
      <td>超长工具输出外置：<code>threshold_chars: 20000</code>、<code>preview_chars: 2000</code>、<code>assistant_turn_inline_budget_chars: 100000</code>、<code>failure_mode: "preserve_raw"</code></td>
    </tr>
    <tr>
      <td class="ov-key"><code>observability.usage_audit</code></td>
      <td class="ov-def"><code>"sqlite"</code></td>
      <td>切 <code>"postgres"</code> 须预执行 <code>openviking/observability/usage_audit/sql/001_usage_audit_postgres.sql</code></td>
    </tr>
    <tr>
      <td class="ov-key"><code>usage_reporter</code></td>
      <td class="ov-def"><code>enabled: false</code></td>
      <td>记忆使用事件上报：<code>file_log</code>（<code>path</code>、<code>resource_id_env</code>）或 <code>custom</code>，按 <code>(tenant_id, object_id)</code> 去重</td>
    </tr>
    <tr>
      <td class="ov-key"><code>enable_task_history_cleanup</code> / <code>gc_freeze_on_startup</code></td>
      <td class="ov-def"><code>true</code> / <code>true</code></td>
      <td>每 5 分钟清理过期任务历史（只读副本设 <code>false</code>）；启动后 <code>gc.freeze()</code>；<code>agent_evolution.enabled</code> 默认 <code>false</code></td>
    </tr>
  </tbody>
</table>

> 认证模式与账号表 SQL 见[身份认证](../../operate/security/authentication.md)；多副本与拆分角色部署见[自建服务部署](../../operate/deployment/self-hosted.md)。

### PostgreSQL 账号存储的 Redis 缓存

安装 `openviking[postgres]`，并在 PostgreSQL 执行 `openviking/server/account_stores/sql/postgres/init.sql`。按下例配置 `server.account_store`，省略 `storage.meta_store`。在 `cache.instances` 中定义对应名称的缓存实例，provider 设为 `"redis"`。

```json
{
  "provider": "redis_postgres",
  "params": {
    "postgres": {"host": "127.0.0.1", "port": 5432, "user": "openviking", "database": "openviking"},
    "cache": {"instance": "accountstore"}
  }
}
```

`redis_postgres` 和 `redis_mysql` 的账号缓存默认在写入 Redis 60 秒后过期。可用正整数 `params.cache.ttl_seconds` 覆盖默认值。如果之前依赖缓存实例的 `default_ttl_seconds` 设置 `redis_mysql` 的 TTL，请在 `params.cache.ttl_seconds` 中填入同一个值以保留原行为。

数据库仍是权威数据源。所有账号写入方应使用相同的 provider、服务名和 Redis 实例，确保写入后各副本的旧缓存失效。如果 Redis 失效操作失败，已有缓存可能在过期前继续返回旧数据。

## 到期调度（`expiry`） {#shared-expiry-store}

Session 空闲提交（`memory.session_auto_commit.enabled`）和 Compile 定时执行（`compile_api.scheduler_enabled`）默认关闭；Git 与快照 GC 均开启时会调度回收（`git.enabled`、`git.snapshot.gc.enabled` 默认均为 `true`）。三个功能共用一份调度存储，全部关闭时不打开到期调度库、不启动 publisher。

单机配置可以省略 `expiry`。SQLite 默认库位于可写持久盘上的 `<storage.workspace>/_system/expiry/expiry.db`，可用 `expiry.sqlite.path` 指定绝对路径，或用 `expiry.sqlite.busy_timeout_ms` 调整锁等待时间（默认 5000 毫秒）。跨机器调度请让服务、publisher 和 worker 使用同一 Redis 实例和命名空间：

```json
{
  "cache": {"instances": {"default": {"provider": "redis", "params": {
    "endpoints": ["redis://redis.example.com:6379"], "default_ttl_seconds": 0
  }}}},
  "expiry": {"provider": "redis", "cache": {"instance": "default"}}
}
```

首先使用显式 `expiry.provider`。未写时，依次选择 `expiry.cache.instance` 指定的 Redis、非 `null` 的 `expiry.sqlite`（`{}` 使用 SQLite 默认参数）、默认 SQLite。选中的后端或 Redis 实例无效时报错，不换库。存量本地任务如何接续见[升级说明](../../operate/deployment/upgrade.md#shared-expiry)。

## 检索、记忆与解析器（`retrieval` / `grep` / `memory` / `parsers`）

```json
{
  "retrieval": {
    "enable_intent": true,
    "apply_rerank_to_context": false
  },
  "grep": { "engine": "auto", "switch_to_remote_threshold": 10000 },
  "glob": { "engine": "fs", "switch_to_remote_threshold": 100 },
  "memory": {
    "extraction_enabled": true,
    "eager_prefetch": true,
    "session_skill_extraction_enabled": false,
    "session_auto_commit": { "enabled": false }
  },
  "queue_workers": {
    "idle_poll_interval_seconds": 0.2,
    "add_resource": { "max_concurrent": 4 },
    "external_parse": { "max_concurrent": 4 },
    "reindex": { "max_concurrent": 4 },
    "session_commit": { "max_concurrent": 4 },
    "external_task": { "max_concurrent": 10 }
  },
  "feishu": { "app_id": "${FEISHU_APP_ID}", "app_secret": "${FEISHU_APP_SECRET}", "domain": "https://open.feishu.cn", "max_concurrent": 4 },
  "parsers": {
    "pdf": { "strategy": "auto", "mineru_endpoint": null, "mineru_token": null },
    "code": { "github_domains": ["github.com", "github.example.com"] },
    "directory": { "preserve_structure": true, "max_depth": 10, "max_concurrent": 4 },
    "anydoc": { "enabled": true }
  }
}
```

<table class="ov-grouped-table">
  <thead>
    <tr><th>模块</th><th>配置项</th><th>默认值</th><th>说明</th></tr>
  </thead>
  <tbody>
    <tr>
      <td class="ov-group" rowspan="2"><code>retrieval</code></td>
      <td class="ov-key"><code>enable_intent</code> / <code>apply_rerank_to_context</code></td>
      <td class="ov-def"><code>true</code> / <code>false</code></td>
      <td>带 <code>session_id</code> 时做意图规划；在配额前用 <code>rerank</code> 重排上下文候选</td>
    </tr>
    <tr>
      <td class="ov-key"><code>recall_intent_timeout_s</code> / <code>rewrite_timeout_s</code></td>
      <td class="ov-def"><code>5s</code> / <code>30s</code></td>
      <td>意图分析与召回改写超时（超时优雅回退）</td>
    </tr>
    <tr>
      <td class="ov-group" rowspan="2"><code>grep</code> / <code>glob</code></td>
      <td class="ov-key"><code>grep.engine</code> / <code>threshold</code></td>
      <td class="ov-def"><code>"auto"</code> / <code>10000</code></td>
      <td><code>"auto"</code> / <code>"fulltext"</code> / <code>"fs"</code>；VikingDB 索引 <code>content</code> 截断至 <strong>1 MB</strong>（原文保留）</td>
    </tr>
    <tr>
      <td class="ov-key"><code>glob.engine</code> / <code>threshold</code></td>
      <td class="ov-def"><code>"fs"</code> / <code>100</code></td>
      <td><code>"auto"</code> 在支持远端 <code>path_glob</code> 的后端按阈值切换</td>
    </tr>
    <tr>
      <td class="ov-group" rowspan="4"><code>memory</code><br><code>expiry</code></td>
      <td class="ov-key"><code>extraction_enabled</code> / <code>skill_extraction</code></td>
      <td class="ov-def"><code>true</code> / <code>false</code></td>
      <td>会话提交时抽取长期记忆 / 可复用 Skill</td>
    </tr>
    <tr>
      <td class="ov-key"><code>eager_prefetch</code> / <code>prefetch_search_topn</code></td>
      <td class="ov-def"><code>true</code> / <code>5</code></td>
      <td>抽取前预取已有记忆；另支持 <code>custom_templates_dir</code>、<code>link_enabled</code></td>
    </tr>
    <tr>
      <td class="ov-key"><code>session_auto_commit</code></td>
      <td class="ov-def"><code>enabled: false</code></td>
      <td>有空闲超时策略的会话通过共享 Expiry 调度自动提交</td>
    </tr>
    <tr>
      <td class="ov-key"><code>expiry.*</code></td>
      <td class="ov-def"><code>shard_count: 128</code></td>
      <td><code>service_name</code>、<code>cache.instance</code>（Redis 须 <code>default_ttl_seconds: 0</code>）、<code>publisher_separate_process: true</code>、<code>session_consumer_concurrency: 8</code></td>
    </tr>
    <tr>
      <td class="ov-group" rowspan="2"><code>queue_workers</code></td>
      <td class="ov-key"><code>&lt;queue&gt;.max_concurrent</code></td>
      <td class="ov-def"><code>4</code>（外任务 <code>10</code>）</td>
      <td><code>add_resource</code>、<code>external_parse</code>、<code>reindex</code>、<code>session_commit</code>、<code>external_task</code>（修改须重启）</td>
    </tr>
    <tr>
      <td class="ov-key"><code>idle_poll_interval_seconds</code></td>
      <td class="ov-def"><code>0.2</code></td>
      <td>所有队列没有可领取消息时的空闲轮询间隔，单位为秒，实际等待上下浮动 10% 以错开不同进程的轮询（修改须重启）。并发满载时，任务完成后立即继续尝试领取；其他情况沿用轮询等待。原生重试在退回队列前等待 1 秒；Semantic 因普通锁冲突生成替代消息时，在投递前等待 1 秒。熔断器和 handoff 恢复退避仍按原有规则执行。</td>
    </tr>
    <tr>
      <td class="ov-group" rowspan="5"><code>parsers</code><br>外部扩展</td>
      <td class="ov-key"><code>pdf</code></td>
      <td class="ov-def"><code>strategy: "auto"</code></td>
      <td><code>"auto"</code> / <code>"local"</code> / <code>"mineru"</code>；支持 <code>mineru_endpoint</code>、<code>mineru_token</code>、<code>mineru_timeout</code>、<code>mineru_bodys</code></td>
    </tr>
    <tr>
      <td class="ov-key"><code>code</code></td>
      <td class="ov-def">公共主机</td>
      <td><code>github_domains</code>、<code>gitlab_domains</code>、<code>azure_devops_domains</code>、<code>code_hosting_domains</code>；离线可设 <code>TREE_SITTER_LANGUAGE_PACK_MANIFEST_URL</code></td>
    </tr>
    <tr>
      <td class="ov-key"><code>directory</code></td>
      <td class="ov-def"><code>max_depth: 10</code></td>
      <td><code>max_concurrent: 4</code>（全局共享）、<code>max_files</code>（Understanding 路由生效）</td>
    </tr>
    <tr>
      <td class="ov-key"><code>feishu</code> / <code>anydoc</code></td>
      <td class="ov-def"><code>open.feishu.cn</code> / <code>true</code></td>
      <td>飞书导入与 Office/EPUB 解析（其余内置：<code>image</code>、<code>audio</code>、<code>video</code>、<code>markdown</code>、<code>html</code>、<code>text</code>、<code>webfeed</code>）</td>
    </tr>
    <tr>
      <td class="ov-key"><code>parser_api</code> / <code>compile_api</code> / <code>bot.compile</code> / <code>rules</code></td>
      <td class="ov-def">未启用 / 默认</td>
      <td>外部 <a href="../../features/understanding-api">Understanding API</a>、远程 Compile Runtime、Bot Compile 并发（受 <code>vlm.max_concurrent</code> 约束）与 Compiled Rule</td>
    </tr>
  </tbody>
</table>

## 加密与日志（`encryption` / `log`）

```json
{
  "encryption": {
    "enabled": true,
    "provider": "local",
    "local": { "key_file": "~/.openviking/master.key" },
    "api_key_hashing": { "enabled": true }
  },
  "log": {
    "level": "INFO",
    "output": "file",
    "rotation": true,
    "rotation_days": 3,
    "rotation_interval": "midnight"
  }
}
```

<table class="ov-grouped-table">
  <thead>
    <tr><th>模块</th><th>配置项</th><th>默认值</th><th>说明</th></tr>
  </thead>
  <tbody>
    <tr>
      <td class="ov-group" rowspan="5"><code>encryption</code></td>
      <td class="ov-key"><code>enabled</code></td>
      <td class="ov-def"><code>false</code></td>
      <td>启用文件级 AES-GCM 静态加密（仅保护新写入，不自动加密存量明文）</td>
    </tr>
    <tr>
      <td class="ov-key"><code>provider</code></td>
      <td class="ov-def"><code>"local"</code></td>
      <td><code>"local"</code>、<code>"volcengine_kms"</code>（云上生产推荐）、<code>"vault"</code></td>
    </tr>
    <tr>
      <td class="ov-key"><code>local</code></td>
      <td class="ov-def"><code>~/.openviking/master.key</code></td>
      <td><code>key_file</code> 或 64 位十六进制 <code>root_key</code>（二者互斥）</td>
    </tr>
    <tr>
      <td class="ov-key"><code>volcengine_kms</code> / <code>vault</code></td>
      <td class="ov-def"><code>cn-beijing</code> / <code>transit</code></td>
      <td>KMS（<code>key_id</code>、<code>region</code>、<code>access_key</code>、<code>secret_key</code>、<code>key_file</code>）或 Vault（<code>address</code>、<code>token</code>）</td>
    </tr>
    <tr>
      <td class="ov-key"><code>api_key_hashing.enabled</code></td>
      <td class="ov-def"><code>false</code></td>
      <td>仅文件账号存储：Argon2id 单向哈希保存 API Key（独立于文件加密）</td>
    </tr>
    <tr>
      <td class="ov-group" rowspan="3"><code>log</code></td>
      <td class="ov-key"><code>level</code></td>
      <td class="ov-def"><code>"INFO"</code></td>
      <td><code>DEBUG</code> / <code>INFO</code> / <code>WARNING</code> / <code>ERROR</code> / <code>CRITICAL</code>（统一控制 Python / Rust / C++，原生改动须重启）</td>
    </tr>
    <tr>
      <td class="ov-key"><code>output</code></td>
      <td class="ov-def"><code>"stdout"</code></td>
      <td><code>"stdout"</code>、<code>"stderr"</code>、<code>"file"</code>（<code>{workspace}/log/openviking.log</code>）或自定义路径</td>
    </tr>
    <tr>
      <td class="ov-key"><code>rotation</code> / <code>format</code></td>
      <td class="ov-def"><code>true</code> / <code>3</code> / <code>midnight</code></td>
      <td>Python 文件轮转并通知 Rust 重开；固定格式 <code>%(asctime)s %(levelname)s %(name)s pid=%(process)d request_id=%(request_id)s trace_id=%(trace_id)s message=%(message)s</code></td>
    </tr>
  </tbody>
</table>

> 火山引擎 KMS、Local 与 HashiCorp Vault 完整配置及存量迁移见[加密与公网代理](../../operate/security/encryption-and-proxy.md)。

## 运行时动态配置作用域

通过管理接口（`PATCH /api/v1/admin/configuration` 或账号级接口，三态语义：省略 = 不变，具体值 = 写入，`null` = 清除覆盖）仅可动态修改以下配置项，永不改写 `ov.conf`（详见[管理员 API](../api/admin.md)）：

| 作用域 | 配置项 | 生命周期 | 生效行为 |
|---|---|---|---|
| 集群 | `agent_evolution` | 动态 | 仅 ROOT 可更新，用作集群默认 |
| 账号 | `feishu`、`agent_evolution` | 动态 | ROOT 或本账号 ADMIN 可更新；账号未配 `feishu` 时回退集群，已配时仅 `domain` 回退 |
| 账号 | `github`、`acl` | 动态 | ROOT 或本账号 ADMIN 可更新，无集群回退 |
| 账号 | `output_language_override`、`memory.extraction_enabled` | 动态 | ROOT 或本账号 ADMIN 可更新；`null` 用集群默认，语言设为 `""` 强制自动检测 |
| 账号 | `vlm`、`query_planner`、`parser_api.api_key` | 动态 | 仅 ROOT 可读写；Planner 顺序：账号 `query_planner` → 账号 `vlm` → 集群 `query_planner` → 集群 `vlm` |
| 账号 | `embedding` | 混合 | 仅 ROOT；凭据/重试/并发/熔断动态更新，模型与向量空间仅创建账号时指定 |
| 账号 | `vectordb` | 仅创建时 | 仅 ROOT 创建账号时设置；仅支持远端 `volcengine`、`vikingdb`、`http` 且须预建集合 |

## 常见配置排障

| 现象 | 排查项 |
|---|---|
| `Invalid API key` | 核对 `api_key`、`api_base`（按量 vs 套餐端点）、账号权限及已导出的 `${NAME}` 环境变量 |
| `Vector dimension mismatch` | 确保 `embedding.*.dimension`、`storage.vectordb.dimension` 与模型输出及已有集合一致 |
| `VLM request timeout` | 检查网络连通性，调高 `vlm.timeout` 或降低 `vlm.max_concurrent` |
| `Rate limit exceeded`（`429`） | 降低 `embedding.max_concurrent` / `vlm.max_concurrent`，必要时提升配额 |
| PostgreSQL PathLock 异常 | 检查 `ragfs/postgres` 原生绑定、已导出 `postgres_dsn_env`、UTF8 编码与一致的 `service_name` |

## 相关文档

- [客户端配置（`ovcli.conf`）](./client.md) · [网关配置](./gateway.md) · [完整 JSON Schema](/schemas/ov.conf.schema.json)
- [`openviking-server` CLI 参考](../cli/openviking-server.md) · [云服务接入](../../operate/deployment/cloud-providers.md)
- [向量后端](../../operate/storage/vector-backends.md) · [存储与缓存](../../operate/storage/storage-and-cache.md) · [加密与公网代理](../../operate/security/encryption-and-proxy.md)
