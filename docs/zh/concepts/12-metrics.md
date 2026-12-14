# 指标与 Metrics

OpenViking 提供面向机器抓取的低基数指标体系，服务于 Prometheus 抓取、OTLP 推送导出、看板与告警。服务端配置（`server.observability`）与排障入口见 [可观测性与排障](../guides/05-observability.md)；Prometheus 与 Grafana 接入见 [使用 Prometheus 和 Grafana 查看 OpenViking 指标](../guides/11-grafana-prometheus.md)。

## 概述

| 能力 | 适合什么 | 输出形式 | 典型使用场景 |
| --- | --- | --- | --- |
| `/metrics` | 在线监控、告警、聚合趋势（低基数、低成本） | Prometheus exposition 文本 | Prometheus 抓取、Grafana 看板 |
| `/api/v1/observer/*` | 人工查看组件瞬时状态快照 | JSON / 状态表 | 排障、健康检查 |
| `/api/v1/stats/*` | 不受抓取基数约束的分析型统计 | JSON | 记忆健康度、陈旧度、session 提取统计 |

## 指标体系架构

OpenViking 指标流水线由四层组成：

```text
业务逻辑 / HTTP 请求 / 后台任务
  -> DataSource（事件发射 / 状态读取）
  -> Collector（语义分流 + 标签 + valid=1/0 回退）
  -> MetricRegistry（指标名、标签约束、账号维度规则）
  -> Exporter（/metrics 的 Prometheus 文本，或 OTLP HTTP/gRPC）
```

- **DataSource**：通过**事件型**（热路径发射检索完成、模型调用、导入阶段等事件）或**读取型**（导出前采集队列、锁、探针状态）提供输入。
- **Collector**：将输入映射为指标语义，附加标签，并在刷新失败时通过 `valid=1/0` 暴露回退状态。
- **MetricRegistry**：维护 OpenViking 指标名、标签约束与 `account_id` 账号维度规则。单次事件的计数与耗时交给 OpenTelemetry SDK 累计；RAGFS 与状态采集器的累计值以快照接入，不重复计数。
- **Exporter**：`/metrics` 使用官方 Prometheus Python 客户端渲染文本；OTLP HTTP/gRPC 使用官方 OpenTelemetry 导出器，沿用 `endpoint`、`headers`、`tls` 与 `export_interval_ms` 配置。

## 标签、基数控制与耗时直方图

### 常见标签

| 标签 | 含义 | 示例 |
| --- | --- | --- |
| `account_id` | 租户维度（仅受控白名单指标族） | `test-account`、`__unknown__`、`__overflow__` |
| `route` | HTTP 路由模板 | `/api/v1/search/find` |
| `method` | HTTP 方法 | `GET`、`POST` |
| `status` | 请求或阶段状态 | `200`、`ok`、`error` |
| `operation` | 结构化操作名称 | `search.find`、`resources.add_resource` |
| `context_type` | 检索上下文类型 | `resource` |
| `provider` | 模型或外部服务提供方 | `volcengine` |
| `model_name` | 模型名称 | `doubao-seed-1-8-251228` |
| `stage` | 阶段标签（语义按指标族定义） | 资源阶段：`parse_artifact`；Token 归因：`embed_query` |
| `valid` | 样本新鲜度（`1` 有效，`0` 回退/过期） | `1`、`0` |

**基数控制规则：**

- `account_id` 默认仅在受控白名单指标族上启用（`metric_allowlist` 为空时输出 `__unknown__`；超出 `max_active_accounts` 预算时落入 `__overflow__`）。
- 禁止将 `user_id`、`session_id`、`resource_uri` 等高基数字段放入指标标签。
- `metric_allowlist` 仅支持**末尾 `*` 的前缀匹配**（如 `openviking_rerank_*`）；不支持单独 `*`、中间通配、完整 glob 或正则。
- `stage` 语义随指标族变化：`openviking_resource_stage_*` 表示资源导入阶段（`parse_artifact`、`target_resolve`、`content_commit`），`openviking_operation_tokens_total` 表示 Token 归因阶段（`embed_query`、`rerank`、`vlm`）。

### 耗时分布与 `bucket_schema`

Python 与 RAGFS 将耗时统计交由各自的 OpenTelemetry SDK 处理，按每十倍数量级 1/2/5 档覆盖到 `5,000,000s`（约 58 天；Python 始于 `0.01s`，RAGFS 始于 `0.0001s`，超出计入 `+Inf`）。桶边界不是超时，看板不应使用 `< 10` 或固定纵轴上限过滤慢操作。

Prometheus 的 `_bucket`、`_count`、`_sum` 与 OTLP Histogram 会根据实际桶边界自动附加 `bucket_schema`（采集器不能自行设置）。**聚合分位数或平均耗时时必须保留 `bucket_schema`**，避免滚动升级混算不兼容分桶（无该标签的旧数据单独成组）：

```promql
histogram_quantile(0.99,
  sum by (le, bucket_schema, operation) (
    rate(openviking_operation_duration_seconds_bucket[5m])
  )
)
```

P95 将 `0.99` 改为 `0.95`；平均耗时按 `(operation, bucket_schema)` 计算 `rate(_sum) / rate(_count)` 且仅在次数大于零时显示（无记录时留空而非填零）。分位数是桶内插值估算。容量规划需计入每组 Python 直方图 30 条、RAGFS 36 条 Prometheus 时序。

## 核心指标族参考

指标序列仅在功能启用、对应事件发生且采集成功时出现；序列缺失不必然等于零。

### 请求与操作

| 指标族 | 类型 | 常见标签 | 含义 |
| --- | --- | --- | --- |
| `openviking_http_requests_total` | Counter | `account_id, method, route, status` | HTTP 请求总量 |
| `openviking_http_request_duration_seconds` | Histogram | `account_id, method, route, status` | HTTP 请求耗时分布 |
| `openviking_http_inflight_requests` | Gauge | `account_id, route` | 当前在途请求数（进程内近似值） |
| `openviking_operation_requests_total` | Counter | `account_id, operation, status` | 结构化操作总量 |
| `openviking_operation_duration_seconds` | Histogram | `account_id, operation, status` | 结构化操作耗时分布 |

### 检索与资源处理

| 指标族 | 类型 | 常见标签 | 含义 |
| --- | --- | --- | --- |
| `openviking_retrieval_requests_total` | Counter | `account_id, context_type` | 检索请求次数 |
| `openviking_retrieval_results_total` | Counter | `account_id, context_type` | 检索返回结果累计数量 |
| `openviking_retrieval_latency_seconds` | Histogram | `account_id, context_type` | 检索耗时分布 |
| `openviking_retrieval_zero_result_total` | Counter | `account_id, context_type` | 检索零结果次数 |
| `openviking_retrieval_rerank_used_total` | Counter | `account_id` | 检索使用重排（Rerank）的次数 |
| `openviking_retrieval_rerank_fallback_total` | Counter | `account_id` | 检索重排（Rerank）回退次数 |
| `openviking_resource_imports_total` | Counter | `account_id, pipeline, source_type` | 已受理资源导入任务数（`pipeline="connector"`，`source_type="repository"` / `"document"`） |
| `openviking_resource_stage_total` | Counter | `account_id, stage, status` | 资源导入各阶段执行次数 |
| `openviking_resource_stage_duration_seconds` | Histogram | `account_id, stage, status` | 资源导入阶段耗时分布 |
| `openviking_resource_wait_duration_seconds` | Histogram | `account_id, operation` | 资源导入等待耗时（如队列等待） |
| `openviking_semantic_summary_degraded_total` | Counter | `account_id, summary_type, error_code` | 语义摘要降级回退次数（按摘要类型与最终错误码） |

内置资源导入 `stage` 取值：`source_prepare`、`parse_artifact`、`target_resolve`、`update_plan`、`content_commit`、`derived_enqueue`、`semantic_queue_wait`、`semantic_execute`、`embedding_queue_wait`、`embedding_execute`。Telemetry bridge 为兼容旧摘要识别 `request`、`process`、`parse`、`finalize`、`summarize`、`wait`、`watch`，但当前构建器不生成这些键（不含 `persist`）。

### 向量检索、记忆与语义节点

| 指标族 | 类型 | 常见标签 | 含义 |
| --- | --- | --- | --- |
| `openviking_vector_searches_total` | Counter | `operation` | 向量检索次数 |
| `openviking_vector_scored_total` | Counter | `operation` | 向量候选打分累计数量 |
| `openviking_vector_passed_total` | Counter | `operation` | 向量候选通过累计数量 |
| `openviking_vector_returned_total` | Counter | `operation` | 向量候选返回累计数量 |
| `openviking_vector_scanned_total` | Counter | `operation` | 向量候选扫描累计数量 |
| `openviking_memory_extracted_total` | Counter | `operation, memory_type` | 记忆提取累计条数，按记忆 schema 类型拆分 |
| `openviking_semantic_nodes_total` | Counter | `status` | 语义节点累计数量 |

### 模型调用、Token 与 AIMD 并发窗口

| 指标族 | 类型 | 常见标签 | 含义 |
| --- | --- | --- | --- |
| `openviking_model_calls_total` | Counter | `model_type, provider, model_name` | 模型调用总量（统一视角） |
| `openviking_model_tokens_total` | Counter | `model_type, provider, model_name, token_type` | 模型 token 累计量（统一视角） |
| `openviking_model_aimd_window` | Gauge | `model_name, model_type, provider, resource` | 离线模型队列的当前 AIMD 并发窗口上限（`model_type` 为 `vlm` 或 `embedding`），每次放行尝试（含 AIMD 重试）前刷新并保留匹配序列清理 |
| `openviking_vlm_calls_total` | Counter | `account_id, provider, model_name` | VLM 提供方调用次数 |
| `openviking_vlm_tokens_input_total` | Counter | `account_id, provider, model_name` | VLM 输入 token |
| `openviking_vlm_tokens_output_total` | Counter | `account_id, provider, model_name` | VLM 输出 token |
| `openviking_vlm_tokens_total` | Counter | `account_id, provider, model_name` | VLM 总 token |
| `openviking_vlm_ingestion_tokens_total` | Counter | `account_id, source_type` | 资源导入阶段 VLM 总 token（`repository` / `document`） |
| `openviking_vlm_call_duration_seconds` | Histogram | `account_id, provider, model_name` | VLM 调用耗时分布 |
| `openviking_embedding_requests_total` | Counter | `account_id, status` | Embedding 业务请求数 |
| `openviking_embedding_latency_seconds` | Histogram | `account_id, status` | Embedding 业务请求耗时 |
| `openviking_embedding_errors_total` | Counter | `account_id, error_code` | Embedding 错误次数 |
| `openviking_embedding_calls_total` | Counter | `account_id, provider, model_name` | Embedding 提供方调用次数（per-call） |
| `openviking_embedding_call_duration_seconds` | Histogram | `account_id, provider, model_name` | Embedding 提供方调用耗时（per-call） |
| `openviking_embedding_tokens_input_total` | Counter | `account_id, provider, model_name` | Embedding 输入 token（per-call 聚合） |
| `openviking_embedding_tokens_output_total` | Counter | `account_id, provider, model_name` | Embedding 输出 token（长期为 0 可能不出现） |
| `openviking_embedding_tokens_total` | Counter | `account_id, provider, model_name` | Embedding 总 token（per-call 聚合） |
| `openviking_embedding_ingestion_tokens_total` | Counter | `account_id, source_type` | 资源导入阶段 Embedding 总 token（`repository` / `document`） |
| `openviking_rerank_calls_total` | Counter | `account_id, provider, model_name` | 重排（Rerank）提供方调用次数（per-call） |
| `openviking_rerank_call_duration_seconds` | Histogram | `account_id, provider, model_name` | 重排（Rerank）提供方调用耗时（per-call） |
| `openviking_rerank_tokens_input_total` | Counter | `account_id, provider, model_name` | 重排（Rerank）输入 token（per-call 聚合） |
| `openviking_rerank_tokens_output_total` | Counter | `account_id, provider, model_name` | 重排（Rerank）输出 token（长期为 0 可能不出现） |
| `openviking_rerank_tokens_total` | Counter | `account_id, provider, model_name` | 重排（Rerank）总 token（per-call 聚合） |
| `openviking_operation_tokens_total` | Counter | `account_id, operation, stage, token_type` | 操作级 Token 归因汇总（总账在 TSDB 侧 `sum(...)` 聚合，不存 `token_type="all/total"`） |

`openviking_model_*` 提供跨模型统一视角，`openviking_vlm_*` 与 `openviking_embedding_*` 适合业务侧针对性看板。`*_requests_*` 对应业务请求，`*_calls_*`、调用耗时与 token 指标族对应按提供方聚合的单次模型调用。

### 队列、Executor 与锁

| 指标族 | 类型 | 常见标签 | 含义 |
| --- | --- | --- | --- |
| `openviking_queue_processed_total` | Counter | `queue` | 队列累计处理量 |
| `openviking_queue_errors_total` | Counter | `queue` | 队列累计错误量 |
| `openviking_queue_pending` | Gauge | `queue` | 队列待处理数 |
| `openviking_queue_in_progress` | Gauge | `queue` | 队列执行中数量 |
| `openviking_queue_process_duration_seconds` | Histogram | `queue, outcome, error_code` | 出队后 handler 处理耗时（`failed` / `exception` 时填充 `error_code`，否则为空） |
| `openviking_queue_end_to_end_duration_seconds` | Histogram | `queue, outcome` | 入队到 handler 结束的端到端耗时（含排队） |
| `openviking_executor_max_workers` | Gauge | `pool, process_role, worker` | asyncio 默认 executor 最大 worker 数 |
| `openviking_executor_threads` | Gauge | `pool, process_role, worker` | asyncio 默认 executor 已创建线程数 |
| `openviking_executor_active_tasks` | Gauge | `pool, process_role, worker` | 默认 executor 当前执行中任务数 |
| `openviking_executor_pending_tasks` | Gauge | `pool, process_role, worker` | 默认 executor 当前排队任务数 |
| `openviking_executor_submitted_total` | Counter | `pool, process_role, worker` | 默认 executor 累计提交任务数 |
| `openviking_executor_completed_total` | Counter | `pool, process_role, worker` | 默认 executor 累计结束任务数（含失败） |
| `openviking_executor_failed_total` | Counter | `pool, process_role, worker` | 默认 executor callable 抛异常次数 |
| `openviking_lock_active` | Gauge | 无 | 当前已发布锁租约数 |
| `openviking_lock_waiting` | Gauge | 无 | 当前等待锁的请求数 |
| `openviking_lock_stale` | Gauge | 无 | 累计清理的过期锁 token 数 |
| `openviking_lock_conflicts_total` | Counter | 无 | 累计锁冲突次数 |
| `openviking_lock_stale_leases_released_total` | Counter | 无 | 已释放过期租约数 |
| `openviking_lock_descendant_scans_total` | Counter | 无 | 已完成后代锁扫描次数 |
| `openviking_lock_descendant_scan_duration_seconds_total` | Counter | 无 | 后代锁扫描累计耗时 |
| `openviking_lock_descendant_scan_duration_seconds` | Histogram | `bucket_schema` | 已完成后代锁扫描耗时分布 |
| `openviking_lock_redis_acquire_duration_seconds` | Histogram | `kind, result, bucket_schema` | Redis 脚本往返含解码耗时（`kind`：`tree`/`exact`；`result`：`ok`、`conflict`、`invalid_token`、`invalid_request`、`invalid_response`、`error`） |
| `openviking_lock_redis_slow_acquisitions_total` | Counter | 无 | Redis 获取往返超 10ms 的次数（含失败） |

- 队列 `outcome` 取值为 `success`、`failed`（handler 返回可 ACK 的失败）、`requeued`、`cancelled` 或 `exception`（抛异常且消息未 ACK）。
- Executor 指标仅统计 `loop.run_in_executor(None, ...)` 与 `asyncio.to_thread(...)`（不含自定义 executor 与 Rust/RAGFS 内部线程）；`failed_total` 统计 callable 抛出的异常，即使上层捕获仍计入。
- Redis 获取指标统计已返回的脚本调用（不含本地校验、manager 冲突等待与响应前取消）；scope、owner 和服务名保留在慢日志中。

### RAGFS

RAGFS 通过一次原生 `metrics()` 调用读取文件系统、缓存、multi-backend 与锁快照并直接覆盖 Registry（内部整数纳秒采样，导出为小数秒，如 `123 ns = 0.000000123s`）。

| 指标族 | 类型 | 常见标签 | 含义 |
| --- | --- | --- | --- |
| `openviking_ragfs_operation_results_total` | Counter | `plugin, operation, status` | 操作成功与失败次数（`exists=false` 计为 `success`；`replace` 使用 `rename`） |
| `openviking_ragfs_operation_duration_seconds` | Histogram | `plugin, operation` | 操作耗时分布（Rust OTel SDK；有样本后导出） |
| `openviking_ragfs_cache_requests_total` | Counter | `kind, result` | 查询缓存命中/未命中次数（`kind="query"`） |
| `openviking_ragfs_cache_backend_fallbacks_total` | Counter | 无 | 缓存未命中后的后端读取次数 |
| `openviking_ragfs_cache_operations_total` | Counter | `operation` | 缓存 get/put/delete 尝试次数 |
| `openviking_ragfs_cache_invalidations_total` | Counter | 无 | 已完成的缓存失效次数 |
| `openviking_ragfs_cache_errors_total` | Counter | 无 | 提供方或缓存数据错误数 |
| `openviking_ragfs_cache_operation_duration_seconds_total` | Counter | `operation` | 缓存 get/put/delete 累计耗时 |
| `openviking_ragfs_multiwrite_background_tasks` | Gauge | 无 | 每个 mount 的活跃 flush runtime（`0` 或 `1`） |
| `openviking_ragfs_multiwrite_pending_events` | Gauge | 无 | 排队、执行或重试中的事件数 |
| `openviking_ragfs_multiwrite_errors_total` | Counter | `worker` | `flush`、`checkpoint`、`catch_up`、`gc` 的最终失败次数 |
| `openviking_ragfs_multiwrite_backend_lag_events` | Gauge | `backend, partition` | 所有账号 `tail - synced_seq` 之和 |
| `openviking_ragfs_multiwrite_protocol_version` | Gauge | `version` | 闭集标签 `v2` 对应的 mount 数 |
| `openviking_ragfs_multiwrite_protocol_status` | Gauge | `status` | 闭集标签 `migrating`、`stable` 对应的 mount 数 |

这组指标不带 `mount` 或 `account_id` 标签；未启用缓存或 multi-backend 时不生成对应指标族。Python `get_stats()` 保留微秒字段。任何 protocol、account 或 segment manifest 不可读或校验失败时，整次快照失败，不会发布部分零 lag。

### 任务、缓存与 Session

| 指标族 | 类型 | 常见标签 | 含义 |
| --- | --- | --- | --- |
| `openviking_task_pending` | Gauge | `task_type` | TaskTracker 快照中待执行任务数 |
| `openviking_task_running` | Gauge | `task_type` | TaskTracker 快照中执行中任务数 |
| `openviking_task_completed` | Gauge | `task_type` | TaskTracker 快照中已完成任务数 |
| `openviking_task_failed` | Gauge | `task_type` | TaskTracker 快照中失败任务数 |
| `openviking_task_cancelling` | Gauge | `task_type` | TaskTracker 快照中正在取消任务数 |
| `openviking_task_cancelled` | Gauge | `task_type` | TaskTracker 快照中已取消任务数 |
| `openviking_task_end_to_end_duration_seconds` | Histogram | `task_type, status` | 终态任务端到端耗时（`completed`、`failed`、`cancelled`） |
| `openviking_task_error_events_total` | Counter | `task_type, error_code` | 失败终态任务数（按归一化错误码） |
| `openviking_cache_hits_total` / `openviking_cache_misses_total` | Counter | `level` | 缓存命中与未命中次数 |
| `openviking_session_lifecycle_total` | Counter | `account_id, action, status` | Session 生命周期事件次数 |
| `openviking_session_archive_total` | Counter | `account_id, status` | Session 归档次数 |

### Feedback（VikingBot 快照 Gauge）

Feedback 指标在每次抓取时重新扫描持久化的 VikingBot session 文件生成聚合快照。所有指标均为 **Gauge**（即使名称以 `_total` 结尾），应直接查询当前值而非套用 `rate()`。

| 指标族 | 类型 | 常见标签 | 含义 |
| --- | --- | --- | --- |
| `openviking_feedback_sessions_scanned_total` | Gauge | `valid` | 当前快照扫描到的 bot session 数 |
| `openviking_feedback_responses_total` | Gauge | `valid` | 纳入快照的 assistant response 总数（含历史遗留） |
| `openviking_feedback_tracked_responses_total` | Gauge | `valid` | 符合当前反馈契约的 response 数（`metadata.feedback_events` / `response_outcomes`，比率分母） |
| `openviking_feedback_responses_with_feedback_total` | Gauge | `valid` | 至少含一条显式反馈事件的 response 数 |
| `openviking_feedback_events_total` | Gauge | `valid` | 显式反馈事件总数 |
| `openviking_feedback_thumb_up_total` / `openviking_feedback_thumb_down_total` | Gauge | `valid` | 点赞与点踩事件数 |
| `openviking_feedback_positive_outcomes_total` / `openviking_feedback_negative_outcomes_total` | Gauge | `valid` | 归类为 positive / negative 反馈结果的 response 数 |
| `openviking_feedback_reasked_outcomes_total` / `openviking_feedback_resolved_outcomes_total` | Gauge | `valid` | 归类为追问（reasked）/ 已解决（resolved）结果的 response 数 |
| `openviking_feedback_follow_up_without_feedback_outcomes_total` | Gauge | `valid` | 有后续追问但无显式反馈的 response 数 |
| `openviking_feedback_coverage` | Gauge | `valid` | 已跟踪 response 中含显式反馈的占比 |
| `openviking_feedback_thumbs_up_rate` / `openviking_feedback_thumbs_down_rate` | Gauge | `valid` | 反馈事件中的点赞 / 点踩占比 |
| `openviking_feedback_positive_feedback_rate` / `openviking_feedback_negative_feedback_rate` | Gauge | `valid` | 已跟踪 response 中正向 / 负向反馈结果的占比 |
| `openviking_feedback_reask_rate` / `openviking_feedback_one_turn_resolution_rate` | Gauge | `valid` | 已跟踪 response 中追问率与一轮解决率 |
| `openviking_feedback_channel_*` | Gauge | `channel, valid` | 按 channel 拆分的体量、结果、覆盖率、点踩率与一轮解决率 |

```promql
# 全局与分 channel 快照 Gauge（筛选 valid="1"）
openviking_feedback_coverage{valid="1"}
openviking_feedback_thumbs_down_rate{valid="1"}
openviking_feedback_one_turn_resolution_rate{valid="1"}
openviking_feedback_channel_coverage{valid="1"}
openviking_feedback_channel_one_turn_resolution_rate{valid="1"}

# 告警：持续出现过期或回退快照
max by (job) (openviking_feedback_events_total{valid="0"})
```

### 探针、健康状态、加密与 Observer 聚合

| 指标族 | 类型 | 常见标签 | 含义 |
| --- | --- | --- | --- |
| `openviking_service_readiness` / `openviking_api_key_manager_readiness` | Gauge | 可含 `valid` | 主服务与 API Key Manager 就绪度 |
| `openviking_storage_readiness` / `openviking_async_system_readiness` / `openviking_retrieval_backend_readiness` | Gauge | `probe, valid` | 存储（`agfs`）、异步系统与检索后端探针 |
| `openviking_model_provider_readiness` | Gauge | `provider, valid` | VLM 客户端能否按配置创建（不检验凭据、额度或远端推理） |
| `openviking_encryption_component_health` / `openviking_encryption_root_key_ready` | Gauge | `valid` | 加密组件总体健康与根密钥就绪度 |
| `openviking_encryption_kms_provider_ready` | Gauge | `provider, valid` | KMS 提供方就绪度 |
| `openviking_encryption_operations_total` / `openviking_encryption_duration_seconds` | Counter / Histogram | `account_id, operation, status` | Python 加解密操作次数与耗时 |
| `openviking_encryption_bytes_total` / `openviking_encryption_payload_size_bytes` | Counter / Histogram | `account_id, operation` | Python 加解密字节数与负载大小 |
| `openviking_encryption_auth_failed_total` | Counter | `account_id, status` | 加密认证失败次数 |
| `openviking_encryption_key_derivation_total` / `openviking_encryption_key_derivation_duration_seconds` | Counter / Histogram | `account_id, status` | 密钥派生次数与耗时 |
| `openviking_encryption_key_load_duration_seconds` | Histogram | `account_id, status, provider` | 密钥加载耗时 |
| `openviking_encryption_key_cache_hits_total` / `openviking_encryption_key_cache_misses_total` | Counter | `account_id, provider` | 密钥缓存命中与未命中次数 |
| `openviking_encryption_key_version_usage_total` | Counter | `account_id, key_version` | 密钥版本使用次数 |
| `openviking_component_health` / `openviking_component_errors` | Gauge | `component, valid` | 组件健康/错误状态（`queue`、`models`、`lock`、`retrieval`、`vikingdb`、`filesystem`） |
| `openviking_observer_components_total` / `openviking_observer_components_unhealthy` / `openviking_observer_components_with_errors` | Gauge | `valid` | Observer 组件总数、不健康数与有错误数 |
| `openviking_vikingdb_collection_health` / `openviking_vikingdb_collection_vectors` | Gauge | `collection, valid` | Collection 健康状态与当前向量数 |
| `openviking_model_usage_available` | Gauge | `model_type, valid` | 模型使用统计是否可用（`vlm`、`embedding`、`rerank`） |

- Python 加密指标不覆盖所有 RAGFS 加密文件 I/O，评估实际文件吞吐需结合 RAGFS 指标。
- 全局向量和检索探针要求配置 Cluster VectorDB；模型提供方探针要求配置 Cluster VLM。

## 租户维度配置

在 `ov.conf` 的 `server.observability.metrics.account_dimension` 下控制 `account_id` 基数：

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
            "openviking_http_inflight_requests",
            "openviking_operation_requests_total",
            "openviking_operation_duration_seconds",
            "openviking_vlm_calls_total",
            "openviking_vlm_call_duration_seconds",
            "openviking_rerank_*"
          ]
        }
      }
    }
  }
}
```

完整 `server.observability` 与 OTLP 导出器配置（`protocol`、`tls`、`endpoint`、`export_interval_ms`、`headers`）见 [可观测性与排障](../guides/05-observability.md)。

## 相关文档

- [可观测性与排障](../guides/05-observability.md) - `server.observability` 配置、OTLP 导出、Trace 与健康探针
- [使用 Prometheus 和 Grafana 查看 OpenViking 指标](../guides/11-grafana-prometheus.md) - Prometheus 抓取与 Grafana 看板
- [Metrics API](../api/09-metrics.md) - `/metrics` 端点行为
- [架构概述](./01-architecture.md) - OpenViking 总体架构
- [多租户](./11-multi-tenant.md) - `account/user/peer` 隔离模型
- [数据加密](./10-encryption.md) - 存储层加密与隔离
- [VikingBot 问答效果反馈观测方案设计](https://github.com/volcengine/OpenViking/blob/main/bot/docs/zh/design/vikingbot-feedback-observability-design.md) - feedback 指标与阶段性落地背景
