---
description: 通过健康探针、Observer 接口、ov tui、Web Studio、请求级 Operation Telemetry、Prometheus/Grafana、OTLP 与离线 Trace 监控和排障 OpenViking。
---

# 监控与排障

按排查目标选择观测入口：服务存活与就绪、数据面落库核验、单次请求排障，还是长期趋势与告警。

| 入口 | 适合看什么 | 典型场景 |
| --- | --- | --- |
| `/health`、`/ready`、`/api/v1/observer/*` | 存活与就绪状态、队列堆积、VikingDB/VLM/锁快照 | 部署验收、值班巡检 |
| `ov tui` | `viking://` 目录树、L0/L1 摘要、正文、向量记录、图片预览 | 核对资源与向量是否真正落库 |
| Web Studio（`/studio`） | 用量看板、审计日志、检索测试、会话浏览 | 交互式可视化排查 |
| Operation `telemetry` | 单次请求耗时、Token、向量/cuVS 路由、导入阶段 | 排查单次慢请求或异常召回 |
| `/metrics` + OTLP | 低基数时序指标、告警、Grafana 看板 | 生产监控与容量规划 |
| `/api/v1/stats/*` | 分析型统计（记忆健康度、陈旧度、提取统计） | 定期质量评估 |

## 健康探针、Observer 接口、`ov tui` 与 Web Studio

### 服务健康与组件快照

- `GET /health`（免鉴权）：存活检查，返回 `{"status": "ok", "healthy": true}`。
- `GET /ready`（免鉴权）：就绪探针，检查 AGFS、VectorDB、APIKeyManager、Embedding 与 Ollama。
- `GET /api/v1/debug/health`（需鉴权）与 `client.is_healthy()`：带鉴权的快速健康检查。
- `X-Process-Time` 响应头：从请求进入服务端到开始发送响应头的耗时（秒，不含流式响应体传输时间）。
- `GET /api/v1/observer/system`（或 `client.get_status()`）：查看整体健康与错误列表；单组件快照见 `/api/v1/observer/{queue,vikingdb,models,lock,retrieval,filesystem}`（详见[系统与运维 API](../../reference/api/system-and-ops.md)）。模型 observer 健康不代表上游密钥有效或额度充足。

### 数据面排查（`ov tui` 与 Web Studio）

运行 `ov tui /` 或 `ov tui viking://resources` 可交互浏览 `viking://` 目录树、查看 `.abstract.md` / `.overview.md` / 正文（支持 `png`/`jpg`/`gif`/`bmp`/`webp`/`tiff` 内联预览）并核对向量记录（`Tab` 切换面板、`.` 展开/折叠、`v` 切换向量视图、`c` 统计向量总数、`n` 翻页、`q` 退出）。

浏览器访问 `http://127.0.0.1:1933/studio`（与服务端同源，在**连接设置**中填入 `X-API-Key`）。核心观测页面包括：**首页**（`/studio`，英文界面为 **Home**，基于 `/api/v1/console/*` 展示 Token、检索与提交趋势）、**请求日志**（`/studio/request-logs`，英文界面为 **Request Logs**，基于 `/api/v1/console/audit` 过滤审计日志）、**资源 / 文件系统**（Resources）、**检索**（Retrieval）与**会话**（Sessions）。

## 请求级 Operation Telemetry

Operation Telemetry 默认关闭，按需在 JSON 请求体中传入 `{"telemetry": true}` 或 `{"telemetry": {"summary": true}}` 即可在顶层返回 `telemetry.id` 与 `telemetry.summary`（当前仅开放摘要模式，不支持 `{"events": true}`）。

```bash
curl -X POST http://localhost:1933/api/v1/search/find \
  -H "Content-Type: application/json" \
  -H "X-API-Key: your-key" \
  -d '{"query": "memory dedup", "limit": 5, "telemetry": true}'
```

对于 multipart 上传接口（`POST /api/v1/resources/temp_upload`），通过表单字段 `-F "telemetry=true"` 开启（分布式临时上传传 `-F "upload_mode=shared"`；Python 客户端可在 `ovcli.conf` 设 `upload.mode: "shared"`，Rust CLI 设 `OPENVIKING_UPLOAD_MODE=shared`）。

支持接口包括 `/api/v1/search/{find,search}`、`/api/v1/resources`、`/api/v1/resources/temp_upload`、`/api/v1/skills`、`/api/v1/skills/find`、`/api/v1/skills/{skill_name}`、`/api/v1/sessions*`（创建、消息、批量、提交、配置）以及 `/api/v1/content/{write,batch-write,set_tags,batch_set_tags}`。Python SDK 高层方法只返回 `result`，需要读取 `payload["telemetry"]["summary"]` 时请直接发 HTTP 请求（如 `httpx`）。注意 `session.commit` 的 telemetry 仅覆盖同步归档与提交，不含后台记忆提取；`wait=false` 的资源导入同理。

### 常见摘要（Summary）分组

始终返回：`summary.operation`、`summary.status`、`summary.duration_ms`。其余分组仅在产生数据时返回（可选组中的 0 值通常省略，cuVS 显存估算除外）：

| 分组 | 核心字段 |
| --- | --- |
| `summary.tokens` | `total`、`llm.{input,output,total}`、`embedding.total` |
| `summary.vector` | `searches`、`scored`、`passed`、`returned`、`scanned`、`scan_reason`；启用 cuVS 时另含 `vector.cuvs`（算法、dtype、`routes`、`filter_kinds`、`micro_batching_*`、`memory.{estimated_peak,free,usable}_bytes_*`、`timings_ms.<stage>.{sum,max}`） |
| `summary.search` | `target_abstract`、`intent_analysis`、`embed_query`、`vector_retrieval`（`duration_ms`）、`typed_queries_count` |
| `summary.resource` | 各阶段耗时（`source_execute`、`source_prepare`、`parse_artifact`、`target_resolve`、`update_plan.*`、`content_commit`、`derived_enqueue`、`semantic.{queue_wait,execute}`、`embedding.{queue_wait,execute}`）及 `flags.{wait,build_index,summarize,watch_enabled}` |
| `summary.queue` | `semantic` 与 `embedding` 的 `{processed,requeue_count,error_count}`（同步等待模式 `wait=true` 导入） |
| `summary.semantic_nodes` | `total`、`done`、`pending`、`running` |
| `summary.memory` | `extracted`、`extract.duration_ms`、`candidates.{total,standard}`、`actions.{created,merged,deleted,skipped,failed}`、`actions_by_type`、`stages.*_ms` |
| `summary.errors` | `stage`、`error_code`、`message` |

## 指标体系架构与核心指标族

OpenViking 指标经过四层链路（`DataSource` → `Collector` → `MetricRegistry` → `Exporter`），通过免鉴权的 `GET /metrics` 输出 Prometheus 文本（默认关闭返回 `404`，生产请在反代层限制访问），并支持 OTLP gRPC/HTTP 推送。

### 标签约束与直方图 `bucket_schema`

- **常见标签：** `account_id`（仅在 `account_dimension.metric_allowlist` 命中的指标上输出，仅支持末尾 `*` 前缀通配；未识别归入 `__unknown__`，超上限归入 `__overflow__`）、`route`、`method`、`status`、`operation`、`context_type`、`provider`、`model_name`、`stage`、`valid`（`"1"` 最新有效 / `"0"` 过期回退）。切勿将高基数字段（`user_id`、`session_id`、`resource_uri`）设为标签。
- **耗时直方图：** Python 从 `0.01s` 起（每标签组 30 条时序），RAGFS 从 `0.0001s` 起（每标签组 36 条时序），按 1/2/5 档覆盖至 `5,000,000s`。直方图自带 `bucket_schema`——**聚合分位数时务必保留 `bucket_schema`**，避免滚动升级混算不同分桶：
  ```promql
  histogram_quantile(0.99,
    sum by (le, bucket_schema, operation) (
      rate(openviking_operation_duration_seconds_bucket[5m])
    )
  )
  ```

### 代表性指标族

只有对应功能开启且产生观测样本时才会输出时序（未出现不代表数值为 0）：

| 子系统 | 核心指标族 | 关键标签与口径 |
| --- | --- | --- |
| HTTP 与操作 | `openviking_http_requests_total`、`openviking_http_request_duration_seconds`、`openviking_http_inflight_requests`、`openviking_operation_requests_total`、`openviking_operation_duration_seconds` | `account_id, method, route, status, operation` |
| 检索与资源导入 | `openviking_retrieval_{requests,results,zero_result,rerank_used,rerank_fallback}_total`、`openviking_retrieval_latency_seconds`、`openviking_resource_imports_total`、`openviking_resource_stage_{total,duration_seconds}`、`openviking_resource_wait_duration_seconds` | 阶段：`source_prepare`、`parse_artifact`、`target_resolve`、`update_plan`、`content_commit`、`derived_enqueue`、`semantic_{queue_wait,execute}`、`embedding_{queue_wait,execute}` |
| 向量、记忆与语义 | `openviking_vector_{searches,scored,passed,returned,scanned}_total`、`openviking_memory_extracted_total`、`openviking_semantic_nodes_total` | `operation, memory_type, status` |
| 模型调用与 Token | `openviking_model_{calls,tokens}_total`、`openviking_model_aimd_window`、`openviking_{vlm,embedding,rerank}_{calls,tokens_input,tokens_output,tokens}_total`、`openviking_{vlm,embedding,rerank}_call_duration_seconds`、`openviking_{vlm,embedding}_ingestion_tokens_total`、`openviking_embedding_{requests,errors}_total`、`openviking_embedding_latency_seconds`、`openviking_operation_tokens_total` | `*_requests_*` 为业务请求视角，`*_calls_*` 为模型调用视角；`aimd_window` 跟踪模型自适应并发窗口；`operation_tokens_total` 需在查询侧跨 `token_type` 聚合求和 |
| 队列、线程池与锁 | `openviking_queue_{processed,errors}_total`、`openviking_queue_{pending,in_progress}`、`openviking_queue_{process,end_to_end}_duration_seconds`、`openviking_executor_{max_workers,threads,active_tasks,pending_tasks}`、`openviking_executor_{submitted,completed,failed}_total`、`openviking_lock_{active,waiting,stale}`、`openviking_lock_{conflicts,stale_leases_released,descendant_scans,redis_slow_acquisitions}_total`、`openviking_lock_{descendant_scan,redis_acquire}_duration_seconds` | 队列 `outcome`：`success`/`failed`/`requeued`/`cancelled`/`exception`；Redis 锁慢调用阈值 > 10ms |
| RAGFS 与多写 | `openviking_ragfs_operation_{results_total,duration_seconds}`、`openviking_ragfs_cache_{requests,backend_fallbacks,operations,invalidations,errors}_total`、`openviking_ragfs_multiwrite_{background_tasks,pending_events,backend_lag_events,protocol_version,protocol_status}`、`openviking_ragfs_multiwrite_errors_total` | 无 `account_id`/`mount` 标签；多写跟踪 `v2`、`migrating`/`stable` 与分区 lag |
| 任务、缓存与会话 | `openviking_task_{pending,running,completed,failed,cancelling,cancelled}`、`openviking_cache_{hits,misses}_total`、`openviking_session_{lifecycle,archive}_total` | `task_type`、`level`、`account_id, action, status` |
| VikingBot 反馈 | `openviking_feedback_{sessions_scanned,responses,tracked_responses,responses_with_feedback,events,thumb_up,thumb_down}_total`、`openviking_feedback_{coverage,thumbs_up_rate,thumbs_down_rate,positive_feedback_rate,negative_feedback_rate,reask_rate,one_turn_resolution_rate}`、`openviking_feedback_channel_*` | 抓取时重算的快照 **Gauge**（直接查当前值，勿套 `rate()`）；对 `valid="0"` 配置告警 |
| 探针与加密 | `openviking_{service,api_key_manager,storage,model_provider,async_system,retrieval_backend}_readiness`、`openviking_component_{health,errors}`、`openviking_vikingdb_collection_{health,vectors}`、`openviking_encryption_{component_health,root_key_ready,kms_provider_ready}`、`openviking_encryption_{operations,bytes,auth_failed,key_derivation}_total` | `valid="1"` 最新有效 / `"0"` 过期回退；`model_provider_readiness` 仅校验客户端构造 |

## 可观测性配置（`server.observability`）

修改配置后须重启 `openviking-server`。使用 OTLP gRPC（`protocol: "grpc"`）时，`headers` 的 key 必须全小写（如 `"x-byteapm-appkey"`）。

```json
{
  "server": {
    "observability": {
      "metrics": {
        "enabled": true,
        "account_dimension": {
          "enabled": true,
          "max_active_accounts": 100,
          "metric_allowlist": [
            "openviking_http_requests_total",
            "openviking_http_request_duration_seconds",
            "openviking_operation_requests_total",
            "openviking_operation_duration_seconds",
            "openviking_vlm_calls_total",
            "openviking_rerank_*"
          ]
        },
        "exporters": {
          "prometheus": { "enabled": true },
          "otel": {
            "enabled": false,
            "protocol": "grpc",
            "tls": { "insecure": true },
            "endpoint": "otel-collector:4317",
            "service_name": "openviking-server",
            "export_interval_ms": 10000,
            "headers": {}
          }
        }
      },
      "traces": {
        "enabled": false,
        "protocol": "grpc",
        "tls": { "insecure": true },
        "endpoint": "otel-collector:4317",
        "service_name": "openviking-server",
        "capture_content": true,
        "headers": {}
      },
      "logs": {
        "enabled": false,
        "protocol": "grpc",
        "tls": { "insecure": true },
        "endpoint": "otel-collector:4317",
        "service_name": "openviking-server",
        "headers": {}
      },
      "dump_body": {
        "enabled": false,
        "max_bytes": 4096
      },
      "usage_audit": {
        "enabled": true,
        "sqlite_path": null,
        "timezone": "local"
      }
    }
  }
}
```

- `traces.capture_content`：设为 `false` 可启用无内容脱敏 trace 模式（仅导出 span 时序、状态码、数值/布尔指标与白名单标识字段，丢弃 events、links、status description、自由文本及 HTTP body dump）。
- `dump_body`：将截断后的 HTTP 请求/响应体挂到 trace span（默认关闭，可能包含敏感信息）。
- `usage_audit`：默认开启供 Web Studio 统计；多实例部署时请为每实例配置独立本地 `sqlite_path`。
- **可选 JSONL 事件上报（`server.observability.reporting`）：** 默认关闭。开启 `reporting.enabled: true` 并配置 `file_log.path` 后，后台线程将空间/成员变更、`cost_bearer`、`source_task_ids`、`first_contributor_user_id` 等事件写入轮转 JSONL（不含正文、提示词和密钥；默认 `telemetry.queue_capacity: 1024`；`reporting.telemetry.deployment.account_id` 支持回退读取环境变量 `OV_METRICS_ACCOUNT_ID`）。POSIX 下新建目录/文件默认权限为 `0700`/`0600`（跨用户采集可配共享组 + setgid 并显式设为 `0750`/`0640`）。详见[服务端配置](../../reference/config/server.md)。

## Prometheus 与 Grafana 接入

1. 在 `ov.conf` 中设置 `server.observability.metrics.enabled: true`，重启服务并确认 `curl http://localhost:1933/metrics` 输出 `openviking_*` 指标。
2. 启动仓库内置 Compose 示例（Prometheus 映射 `:30909`、Grafana 映射 `:13000`，默认账号 `admin`/`admin`；仅本地使用时请将端口绑定至 `127.0.0.1`）：
   ```bash
   # 方案 A：OpenViking 监听 0.0.0.0（容器内访问 host.docker.internal）
   docker compose -f examples/grafana/docker-compose.yml up -d

   # 方案 B：Linux 本机回环（host 网络，保持 OpenViking 监听 127.0.0.1）
   docker compose -f examples/grafana/docker-compose.localhost.yml up -d
   ```
3. 按实际服务端口修改 `examples/grafana/prometheus.yml` 或 `prometheus.localhost.yml`（示例默认端口 `30300`，OpenViking 默认端口 `1933`），然后重启 Prometheus：
   ```yaml
   scrape_configs:
     - job_name: openviking
       metrics_path: /metrics
       static_configs:
         - targets: ["127.0.0.1:1933"]
   ```
4. Compose 会自动配置 Prometheus 数据源并加载 `examples/grafana/openviking_demo_dashboard.json`（效果参考：[grafana-demo-dashboard.png](/grafana-demo-dashboard.png)）及 `OpenViking - Feedback Baseline`。如需导入 `examples/grafana/openviking_token_demo_dashboard.json`，请先安装 `tim012432-calendarheatmap-panel` 插件。

常用 PromQL 示例（Grafana Explore）：

```promql
# 按路由和状态码查看 QPS
sum by (route, status) (rate(openviking_http_requests_total[5m]))

# P95 HTTP 延迟（必须保留 bucket_schema）
histogram_quantile(0.95, sum by (le, route, bucket_schema) (rate(openviking_http_request_duration_seconds_bucket[5m])))

# 队列积压与模型调用速率
openviking_queue_pending
rate(openviking_model_calls_total[5m])

# VikingBot 反馈覆盖率（快照 Gauge，不要套 rate()）
openviking_feedback_coverage{valid="1"}

# 列出当前全部活跃 OpenViking 指标
{__name__=~"openviking_.*"}
```

## 离线本地 Trace 收集与排障

在离线环境或 `telemetry.summary` 不足以定位问题时，可将 OpenTelemetry Trace 写入本地轮转 JSONL 文件：

```json
{
  "server": {
    "observability": {
      "traces": {
        "enabled": true,
        "protocol": "local",
        "service_name": "openviking-server",
        "local_path": "~/.openviking/logs/traces.jsonl",
        "local_rotation_mb": 40,
        "local_backup_count": 2
      }
    }
  }
}
```

重启服务并复现问题，等待数秒（或优雅停止服务以刷盘），将 `~/.openviking/logs/traces.jsonl*` 连同 `trace_id`、复现时间段、步骤、版本和脱敏后的 `ov.conf` 一并提交给管理员。管理员可在具备 OTLP 访问能力的源码环境执行上传：

```bash
python tests/upload_offline_trace.py \
  --file /path/to/traces.jsonl \
  --config /path/to/otlp-upload-ov.conf
```

（仅上传当前文件可加 `--no-include-rotated`。）

### 常见监控排查

| 现象 | 检查与处理 |
| --- | --- |
| `/metrics` 返回 `404 Prometheus metrics are disabled.` | 设置 `server.observability.metrics.enabled: true` 并重启服务 |
| `/metrics` 正常但 Prometheus 查无数据 | 核对 `prometheus.yml` 中的端口/IP（Linux 容器访问宿主机可将 `host.docker.internal` 换为宿主机 IP）并查看 Prometheus 日志 |
| 导入 Dashboard 后面板为空 | 确认绑定的 Prometheus 数据源无误，在 Explore 验证 `{__name__=~"openviking_.*"}`，并触发对应接口产生初始样本 |
| 探针或反馈指标出现 `valid="0"` | 采集刷新失败并回退到旧快照，请检查服务端日志与依赖连通性 |

## 相关文档

- [系统与运维 API](../../reference/api/system-and-ops.md) · [服务端配置参考](../../reference/config/server.md) · [常见问题](faq.md)
