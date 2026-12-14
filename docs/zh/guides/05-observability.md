# 可观测性与排障

按排查目标选择入口：服务是否就绪、数据是否写入、单次请求发生了什么，或一段时间内指标如何变化。

## 先选哪个入口

| 入口 | 适合看什么 | 典型场景 |
| --- | --- | --- |
| `/health`、`/ready`、`observer/*` | 服务健康状态、队列积压、VikingDB 与 VLM 状态 | 部署验收、值班巡检 |
| `ov tui` | `viking://` 文件树、目录摘要、文件正文、向量记录、图片预览 | 开发调试、核对数据是否真正落库 |
| `Web Studio`（`/studio`） | 同源 Web UI：Home 趋势、Resources 浏览、Retrieval 检索、Request Logs | 不手敲命令的交互式排查 |
| `telemetry` | 单次请求耗时、token 消耗、向量检索、资源导入阶段 | 排查一次具体调用为什么慢或结果异常 |
| `/metrics` | 请求量趋势、错误率、时延分布、队列与探针状态 | Prometheus 抓取、Grafana 看板、告警规则 |

## 服务健康与组件状态

### 健康探针与快速检查

`/health` 提供无需认证的存活检查；就绪检查使用 `/ready`。模型 observer 的健康状态不证明提供方凭据有效或调用成功，详见 [系统 API](../api/07-system.md)。

```bash
curl http://localhost:1933/health
# {"status": "ok", "healthy": true}

curl http://localhost:1933/api/v1/debug/health \
  -H "X-API-Key: your-key"
# {"status": "ok", "result": {"healthy": true}}
```

在 Python（`SyncHTTPClient`）中，可用 `client.is_healthy()` 做布尔检查，或用 `client.get_status()` 获取完整组件报告。

### 整体与单组件 Observer 接口

```bash
curl http://localhost:1933/api/v1/observer/system \
  -H "X-API-Key: your-key"
```

```json
{
  "status": "ok",
  "result": {
    "is_healthy": true,
    "errors": [],
    "components": {
      "queue": {"name": "queue", "is_healthy": true, "has_errors": false, "status": "ok"},
      "vikingdb": {"name": "vikingdb", "is_healthy": true, "has_errors": false, "status": "ok"},
      "models": {"name": "models", "is_healthy": true, "has_errors": false, "status": "ok"},
      "lock": {"name": "lock", "is_healthy": true, "has_errors": false, "status": "ok"},
      "retrieval": {"name": "retrieval", "is_healthy": true, "has_errors": false, "status": "ok"},
      "filesystem": {"name": "filesystem", "is_healthy": true, "has_errors": false, "status": "ok"}
    }
  }
}
```

| 端点 | 组件 | 说明 |
| --- | --- | --- |
| `GET /api/v1/observer/queue` | Queue | 处理队列状态 |
| `GET /api/v1/observer/vikingdb` | VikingDB | 向量数据库状态 |
| `GET /api/v1/observer/models` | Models | VLM、Embedding 与重排（Rerank）模型状态 |
| `GET /api/v1/observer/lock` | Lock | 锁和事务状态 |
| `GET /api/v1/observer/retrieval` | Retrieval | 检索次数与耗时（不代表相关性评估） |
| `GET /api/v1/observer/filesystem` | Filesystem | 文件系统操作指标 |

### 响应时间头

`X-Process-Time` 表示请求进入服务端到发送响应头的耗时（秒），流式响应不包含完整响应体的传输时间：

```bash
curl -v http://localhost:1933/api/v1/fs/ls?uri=viking:// \
  -H "X-API-Key: your-key" 2>&1 | grep -i X-Process-Time
# < X-Process-Time: 0.0023
```

## 用 `ov tui` 检查数据面

`ov` CLI 内置 TUI 文件浏览器（前提：OpenViking Server 已启动、已配置 `ovcli.conf`，且当前 `X-API-Key` 有权读取目标租户数据）：

```bash
ov tui /
ov tui viking://resources
```

适合核对 `viking://resources` 与 `viking://user`（session 位于 `viking://user/{user_id}/sessions`）下的实际落库数据，以及向量记录是否写入。

| 按键 | 功能 |
| --- | --- |
| `q` | 退出 |
| `Tab` | 在左侧树和右侧内容面板间切换焦点 |
| `j` / `k` | 向下 / 向上移动 |
| `.` | 展开或折叠目录 |
| `g` / `G` | 跳到顶部或底部 |
| `v` | 切换向量记录视图 |
| `n` / `c` | 向量视图下一页 / 统计当前 URI 向量总数 |

常见流程：执行 `ov tui viking://resources`，确认右侧能看到 `abstract`、`overview` 或正文（受支持的图片 `png`、`jpg`、`jpeg`、`gif`、`bmp`、`webp`、`tiff`、`tif` 直接内联预览），再按 `v` 和 `c`（必要时按 `n` 翻页）确认向量记录。

## 用 Web Studio 做 Web 观测

OpenViking Server 直接在自身端口的 `/studio` 提供 Web Studio 前端（`http://127.0.0.1:1933/studio`），无需单独进程。首次使用时在右上角 **Connection** 对话框填入 `X-API-Key`（base URL 默认同源）。写操作（`Add Resource`、`Add Memory`、租户/用户管理）由当前 API Key 鉴权，没有额外的 `--write-enabled` 开关。

| 页面 | 路径 | 观测用途 |
| --- | --- | --- |
| Home | `/studio` | 今日 token 消耗、检索次数、context commits 趋势、agent 访问汇总（`/api/v1/console/*`） |
| Request Logs | `/studio/request-logs` | 按账号、用户、agent 或路由过滤审计日志（`/api/v1/console/audit`） |
| Resources | `/studio/resources` | 浏览 URI、查看目录和文件、上传资源 |
| Retrieval | `/studio/retrieval` | 直接发 `find` / `search` / `grep` 并查看结果 |
| Sessions | `/studio/sessions` | 浏览 session 历史、消息流与记忆提交流程 |

查看 `find`、`add-resource`、`session.commit` 等单次操作的 `telemetry.summary`，请按 [操作级 Telemetry 参考](07-operation-telemetry.md) 直接读取 HTTP API 或 SDK 响应。

## 请求级 Operation Telemetry

在请求体中传入 `"telemetry": true`，即可在响应中附带结构化摘要，包含总耗时、LLM/Embedding token 消耗、向量检索次数与扫描量、资源导入阶段耗时及 `session.commit` 记忆提取统计：

```bash
curl -X POST http://localhost:1933/api/v1/search/find \
  -H "Content-Type: application/json" \
  -H "X-API-Key: your-key" \
  -d '{
    "query": "memory dedup",
    "limit": 5,
    "telemetry": true
  }'
```

完整字段、支持范围和更多示例见 [操作级 Telemetry 参考](07-operation-telemetry.md)。

## 可观测性配置（`server.observability`）

信号级可观测性配置统一放在 `~/.openviking/ov.conf`（或 `--config` 指定文件）的 `server.observability` 下，修改后需重启 OpenViking Server：

- `metrics`：Prometheus `/metrics` 与 OTLP 指标导出。默认关闭（未启用时 `/metrics` 返回 `404` 及 `Prometheus metrics are disabled.`）。启用后 `/metrics` 无需认证（`curl http://localhost:1933/metrics`），如需限制请在网关或反向代理侧保护。
- `traces`：OpenTelemetry trace 导出（`grpc`、`http` 或 `local` JSONL）。
- `logs`：OpenTelemetry log 导出（`grpc` 或 `http`）。
- `dump_body`：将按 content-type 过滤、按字节截断的 HTTP 请求/响应体挂到当前 trace span。默认关闭，因为响应体可能包含密钥或高基数内容。
- `usage_audit`：按请求记录的 SQLite 用量/成本审计日志（默认开启）。多实例部署应为 `sqlite_path` 指定每实例独立的本地路径；`timezone` 控制时间戳时区本地化。

```json
{
  "server": {
    "observability": {
      "metrics": {
        "enabled": true,
        "exporters": {
          "prometheus": {
            "enabled": true
          },
          "otel": {
            "enabled": true,
            "protocol": "grpc",
            "tls": {
              "insecure": true
            },
            "endpoint": "otel-collector:4317",
            "service_name": "openviking-server",
            "export_interval_ms": 10000,
            "headers": {}
          }
        }
      },
      "traces": {
        "enabled": true,
        "protocol": "grpc",
        "tls": {
          "insecure": true
        },
        "endpoint": "otel-collector:4317",
        "service_name": "openviking-server",
        "headers": {}
      },
      "logs": {
        "enabled": true,
        "protocol": "grpc",
        "tls": {
          "insecure": true
        },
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

- `headers` 在 `traces`、`logs` 与 `metrics.exporters.otel` 中配置格式一致，用于透传自定义 OTLP 鉴权头。`protocol="grpc"` 时作为 gRPC metadata 发送，key 必须小写（如 `x-byteapm-appkey`）；`protocol="http"` 不受此限。
- 指标架构、标签、`bucket_schema` 与完整 `openviking_*` 指标目录见 [指标与 Metrics](../concepts/12-metrics.md)。
- Prometheus 抓取、Docker Compose 与 Grafana 看板配置见 [使用 Prometheus 和 Grafana 查看 OpenViking 指标](11-grafana-prometheus.md)。

## 可选 JSONL 事件上报

在 `ov.conf` 中设置 `server.observability.reporting.enabled` 为 `true` 并指定 `server.observability.reporting.file_log.path` 即可开启本地 JSONL 事件上报（默认关闭，改后需重启）。路径无效或不可写时会记录错误并跳过 Dashboard 上报。

```json
{
  "server": {
    "observability": {
      "reporting": {
        "enabled": true,
        "file_log": {
          "path": "/var/log/metric_logs/dashboard.jsonl"
        },
        "telemetry": {
          "queue_capacity": 1024,
          "deployment": {
            "account_id": "cloud-account",
            "resource_id": "library",
            "region": "cn-beijing"
          }
        }
      }
    }
  }
}
```

**投递与事件语义**

- 包括 `space_change` 与 `membership_change` 在内的事件先入内存队列（`reporting.telemetry.queue_capacity`，默认 `1024`），由后台线程写入并轮转。写入失败与丢弃会被统计，不阻塞业务请求；停机时请预留优雅退出时间排空队列。
- 每行一个 JSON 事件；采集器需同时覆盖当前文件与轮转副本。事件不包含原文、提示词或 API Key。
- `space_change` 与 `membership_change` 的 `change_type=deleted` 在首次保存删除标记时生成一次（后台清理及重试复用该标记）。资源增量重新导入会在计划删除成功后上报删除事件。`resources` 与 `agent` 范围的新文件记录 `first_contributor_user_id`。
- VLM 返回结果但缺少用量时仍上报 `call_count=1`，未知 token 字段为 `null`（汇总仅累加已知值，全部未知时保持 `null`）。
- **部署身份与费用归属**：可在 `reporting.telemetry.deployment` 中设置 `account_id`、`resource_id` 和 `region`；环境变量 `OV_METRICS_ACCOUNT_ID`、`OV_RESOURCE_ID` 和 `OV_REGION` 用作后备值（例如未配置 `reporting.telemetry.deployment.account_id` 时回退读取 `OV_METRICS_ACCOUNT_ID`）。原始空间和成员保留在 `ov_account_id`、`ov_user_id`。实际选中的 VLM／Embedding 凭据将 `cost_bearer`（`ov`、`customer` 或 `unknown`）带入成功与失败调用（含候选切换）。ROOT 通过配置接口下发或轮换空间级模型凭据时一并持久化 `cost_bearer`；模型配置节仅允许 ROOT 修改。
- **共享记忆批处理**：上报归属取自本批输入请求，不沿用长期定时协程的旧请求上下文。多个提交共用的模型调用只上报一次，以 `source_task_ids` 记录已知来源任务（无唯一归属时 `task_id`、`request_id` 为空），不可展开或向每个来源任务重复计费。文件变更可明确匹配时恢复单一来源，真正合并多任务的写入采用同等的多来源表达；空间与成员身份来自本批请求上下文。

**权限与轮转（`reporting.file_log`）**

- 可选轮转间隔、备份数和权限设置在 `server.observability.reporting.file_log` 下配置。
- POSIX 系统上，新建目录（含缺失的中间目录）默认 `0700`，日志文件默认 `0600`（创建、轮转及重开当前文件时强制生效，不修改进程全局 umask，且不自动 chmod 已有父目录）。
- 采集器使用独立用户时，预先建立共享专用日志组和 setgid 目录，再显式设置 `directory_mode` 为 `"0750"`、`file_mode` 为 `"0640"`。文件仅允许 `0600`/`0640`，目录仅允许 `0700`/`0750`。升级时请单独检查已有目录与历史轮转文件权限。Windows 通过部署方 ACL 控制访问。

## 生成本地 Trace 并提交排查

当 `telemetry.summary` 不足以定位问题（如无法直连 OTLP 后端的离线环境）时，可将 OpenTelemetry trace 写入本地 JSONL 文件并提交给管理员或支持人员。

### 1. 开启本地 trace 文件

在 `~/.openviking/ov.conf` 中加入以下配置并重启 OpenViking Server：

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

当 `~/.openviking/logs/traces.jsonl` 达到 `local_rotation_mb` 后，会自动轮转为 `traces.jsonl.1`、`traces.jsonl.2` 等文件。

### 2. 复现、验证并打包提交

执行复现操作后等待数秒（或优雅停止服务端以触发 batch exporter 刷盘），然后检查输出：

```bash
ls -lh ~/.openviking/logs/traces.jsonl*
tail -n 3 ~/.openviking/logs/traces.jsonl
```

若无文件或为空，请检查服务端是否已重启加载新 `ov.conf`、`enabled` 是否为 `true`、`protocol` 是否为 `"local"`，以及 `~/.openviking/logs` 是否可写。

打包当前及轮转文件，连同 `trace_id`（或复现时间段与步骤）、OpenViking 版本/commit、脱敏配置和相关错误日志提交给管理员：

```bash
tar czf /tmp/openviking-traces.tgz -C ~/.openviking/logs traces.jsonl*
```

### 3. 管理员上传参考

管理员在有 OpenViking 源码且可访问远端 OTLP 后端的机器上，从仓库根目录运行上传脚本（读取 `ov.conf` 中 `server.observability.traces` 的远端 `grpc`/`http` 目标配置）：

```bash
# 使用当前 ov.conf，默认按从旧到新顺序一并上传轮转文件
python tests/upload_offline_trace.py --file /path/to/traces.jsonl

# 指定独立上传目标配置，或仅上传当前文件
python tests/upload_offline_trace.py \
  --file /path/to/traces.jsonl \
  --config /path/to/upload-ov.conf \
  --no-include-rotated
```

上传成功后脚本会打印批次数、span 数及 `trace_ids` 列表，便于在 trace 后端继续分析。

## 相关文档

- [使用 Prometheus 和 Grafana 查看 OpenViking 指标](11-grafana-prometheus.md) - Prometheus 抓取与 Grafana 看板配置
- [指标与 Metrics](../concepts/12-metrics.md) - 指标架构、标签与完整 `openviking_*` 目录
- [操作级 Telemetry 参考](07-operation-telemetry.md) - 请求级结构化追踪
- [系统 API](../api/07-system.md) - 系统与 observer 接口参考
- [部署](03-deployment.md) - 服务端设置
- [认证](04-authentication.md) - API Key 设置
