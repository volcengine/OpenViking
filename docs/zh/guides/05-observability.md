# 可观测性与排障

按排查目标选择入口：服务是否就绪、数据是否写入、单次请求发生了什么，或一段时间内指标如何变化。

## 先选哪个入口

| 入口 | 适合看什么 | 典型场景 |
| --- | --- | --- |
| `/health`、`/ready`、`observer/*` | 服务是否健康、队列是否堆积、VikingDB/VLM 状态 | 部署验收、值班巡检 |
| `ov tui` | `viking://` 文件树、目录摘要、文件正文、向量记录、受支持图片文件的预览 | 开发调试、核对资源是否真正落库 |
| `Web Studio`（`/studio`） | 同 OV server 的 Web UI：Home 看 token / 检索 / context commits 趋势，Resources 浏览 URI，Retrieval 直接发 find，Request Logs 看审计日志 | 不想手敲命令时做交互式排查 |
| `telemetry` | 单次请求耗时、token、向量检索、资源处理阶段 | 排查一次具体调用为什么慢、为什么结果异常 |
| `/metrics` | 请求量趋势、错误率、时延分布、队列与探针状态 | Prometheus 抓取、Grafana 看板、告警规则 |

## 服务健康与组件状态

### 健康检查

`/health` 提供无需认证的存活检查，下方仅展示部分响应字段。就绪检查用 `/ready`。模型 observer 的健康状态不证明凭证有效或调用成功，详见[系统状态](../api/07-system.md)。

```bash
curl http://localhost:1933/health
```

```json
{"status": "ok", "healthy": true}
```

### 整体系统状态

**Python HTTP SDK（`SyncHTTPClient`）**

```python
status = client.get_status()
print(f"Healthy: {status['is_healthy']}")
print(f"Errors: {status['errors']}")
```

**HTTP API**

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
      "queue": {"name": "queue", "is_healthy": true, "has_errors": false, "status": "..."},
      "vikingdb": {"name": "vikingdb", "is_healthy": true, "has_errors": false, "status": "..."},
      "models": {"name": "models", "is_healthy": true, "has_errors": false, "status": "..."},
      "lock": {"name": "lock", "is_healthy": true, "has_errors": false, "status": "..."},
      "retrieval": {"name": "retrieval", "is_healthy": true, "has_errors": false, "status": "..."},
      "filesystem": {"name": "filesystem", "is_healthy": true, "has_errors": false, "status": "..."}
    }
  }
}
```

### 组件状态

| 端点 | 组件 | 描述 |
| --- | --- | --- |
| `GET /api/v1/observer/queue` | Queue | 处理队列状态 |
| `GET /api/v1/observer/vikingdb` | VikingDB | 向量数据库状态 |
| `GET /api/v1/observer/models` | Models | VLM、Embedding 和 Rerank 模型状态 |
| `GET /api/v1/observer/lock` | Lock | 锁和事务状态 |
| `GET /api/v1/observer/retrieval` | Retrieval | 检索次数和耗时，不代表相关性评估 |
| `GET /api/v1/observer/filesystem` | Filesystem | 文件系统操作指标 |

例如：

```bash
curl http://localhost:1933/api/v1/observer/queue \
  -H "X-API-Key: your-key"
```

### 快速健康检查

**Python HTTP SDK（`SyncHTTPClient`）**

```python
if client.is_healthy():
    print("System OK")
```

**HTTP API**

```bash
curl http://localhost:1933/api/v1/debug/health \
  -H "X-API-Key: your-key"
```

```json
{"status": "ok", "result": {"healthy": true}}
```

### 响应时间

`X-Process-Time` 表示请求进入服务端到发送响应头的耗时，单位为秒。流式响应不包含完整响应体的传输时间：

```bash
curl -v http://localhost:1933/api/v1/fs/ls?uri=viking:// \
  -H "X-API-Key: your-key" 2>&1 | grep -i X-Process-Time
# < X-Process-Time: 0.0023
```

这部分解决的是“服务现在是不是活着、是不是堵了、哪个组件有问题”。如果你要看某一次请求内部发生了什么，请继续看 telemetry。

## 用 `ov tui` 看数据面

`ov` CLI 里有一个独立的 TUI 文件浏览器命令：

```bash
ov tui /
```

也可以从某个 scope 直接进入：

```bash
ov tui viking://resources
```

使用前提：

- OpenViking Server 已启动
- 已配置好 `ovcli.conf`
- 当前 `X-API-Key` 有权读取对应租户数据

这个 TUI 适合做两类观测：

- 看 `viking://resources` 和 `viking://user` 下实际落了哪些数据
  （session 位于 `viking://user/{user_id}/sessions`）
- 看某个 URI 对应的向量记录是否已经写入，以及数量是否符合预期

常用按键：

- `q`：退出
- `Tab`：在左侧树和右侧内容面板之间切换焦点
- `j` / `k`：上下移动
- `.`：展开或折叠目录
- `g` / `G`：跳到顶部或底部
- `v`：切换到向量记录视图
- `n`：在向量记录视图里加载下一页
- `c`：在向量记录视图里统计当前 URI 的向量总数

一个常见排查流程是：

1. 用 `ov tui viking://resources` 找到目标文档或目录。
2. 确认右侧能看到 `abstract` / `overview` / 正文内容（受支持的图片文件 —— `png` / `jpg` / `jpeg` / `gif` / `bmp` / `webp` / `tiff` / `tif` —— 会直接渲染预览）。
3. 按 `v` 进入向量记录视图，确认该 URI 下是否已经有向量数据。
4. 按 `c` 查看总量，必要时按 `n` 翻页继续核对。

TUI 更偏“数据面排查”。它适合回答“资源到底有没有进去”“向量到底有没有写进去”，但不直接展示单次请求的 token 或阶段耗时。

## 用 Web Studio 做 Web 观测

OV server 自身在 `/studio` 提供 Web Studio 前端 —— 不需要单独进程，跟着 `openviking-server` 一起起来就行。

```text
http://127.0.0.1:1933/studio
```

第一次使用时，在右上角 Connection 对话框里填入 `X-API-Key`，base URL 默认就是当前同源（也就是 `/studio` 来自哪个域名，API 就走那个域名）。

当前比较适合观测的页面有：

- `Home`（`/studio`）：今日 token 消耗、检索次数、context commits 趋势、agent 访问汇总 —— 直接读 `/api/v1/console/*` BFF
- `Request Logs`（`/studio/request-logs`）：审计日志、按 account / user / agent / route 过滤，对应 `/api/v1/console/audit`
- `Resources`（`/studio/resources`）：浏览 URI、查看目录和文件、上传资源
- `Retrieval`（`/studio/retrieval`）：直接发 find / search / grep 请求并查看结果
- `Sessions`（`/studio/sessions`）：浏览 session 历史、查看 message / memory 提交流程

写操作（`Add Resource`、`Add Memory`、租户/用户管理）通过当前已登录的 API key 鉴权，没有额外的 `--write-enabled` 开关需要打开。

Studio 从 `/api/v1/console/*` 读取 dashboard summary、token series、context commits 和 audit logs。查看 `find`、`add-resource` 和 `session commit` 等操作的 `telemetry.summary` 时，按[操作遥测](07-operation-telemetry.md)读取完整 HTTP 响应。

Studio 更适合“边点边看”的交互式排查；如果你要把观测数据接到自己的日志系统或自动化链路，建议直接调用 HTTP API 或 SDK，并显式请求 telemetry。

## 请求级 Telemetry

OpenViking 的请求级追踪能力对外名称是 `operation telemetry`。它会在响应里附带一份结构化摘要，用来说明这次调用里发生了什么，例如：

- 总耗时
- LLM / embedding token 消耗
- 向量检索次数、扫描量、返回量
- 资源导入阶段耗时
- `session.commit` 的 memory 提取统计

最常见的请求方式是在 body 里显式传：

```json
{"telemetry": true}
```

例如：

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

完整字段、支持范围和更多示例见：

- [操作级 Telemetry 参考](07-operation-telemetry.md)

## 产生本地 Trace 并提交排查

如果一次问题无法只靠响应里的 `telemetry.summary` 判断，可以让 OpenViking 把 OpenTelemetry trace 写到本地 JSONL 文件。用户把 JSONL 文件和有问题的 `trace_id` 提交给管理员/支持人员，由管理员上传到排查环境并继续分析。这个方式适合离线客户环境、无法直连 OTLP 后端的环境，或者需要把复现过程打包给支持人员分析的场景。

### 1. 开启本地 trace 文件

在运行 OpenViking Server 的机器上，编辑 `~/.openviking/ov.conf`（或你启动时通过 `--config` 指定的配置文件），加入或调整：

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

改完后需要**重启 OpenViking Server**。默认文件路径是：

```text
~/.openviking/logs/traces.jsonl
```

当文件达到 `local_rotation_mb` 后会轮转，例如：

```text
~/.openviking/logs/traces.jsonl.2
~/.openviking/logs/traces.jsonl.1
~/.openviking/logs/traces.jsonl
```

### 2. 复现问题并确认 trace 已产生

启动服务后，执行能复现问题的操作，例如一次 `find`、资源导入、`session commit` 或 agent 调用。操作完成后等待几秒，或优雅停止服务以便 batch exporter 刷盘，然后检查文件：

```bash
ls -lh ~/.openviking/logs/traces.jsonl*
tail -n 3 ~/.openviking/logs/traces.jsonl
```

如果没有文件或文件为空，优先检查：

- Server 是否已重启并加载了新的 `ov.conf`
- `server.observability.traces.enabled` 是否为 `true`
- `server.observability.traces.protocol` 是否为 `"local"`
- 当前进程是否有权限写入 `~/.openviking/logs`

### 3. 提交 trace 文件给管理员

这一步通常由**用户提交材料，管理员/支持人员上传并排查**：

1. 用户不要直接上传到排查环境，只需要把本地 JSONL 文件交给管理员/支持人员。
2. 如果已经知道有问题的 `trace_id`，请和 JSONL 一起提交。
3. 如果不确定具体 `trace_id`，请至少提供复现时间段、操作步骤和相关请求/错误日志，方便管理员从文件中定位。

建议提交当前文件和轮转文件：

```text
~/.openviking/logs/traces.jsonl
~/.openviking/logs/traces.jsonl.1
~/.openviking/logs/traces.jsonl.2
```

也可以先打包后再提交：

```bash
cd ~/.openviking/logs
tar czf /tmp/openviking-traces.tgz traces.jsonl*
```

提交给管理员/支持人员的信息建议包括：

- `traces.jsonl*` 文件或打包后的 `openviking-traces.tgz`
- 有问题的 `trace_id`（如果已知）
- 复现问题的时间段和操作步骤
- OpenViking 版本/commit、启动命令、关键配置（去掉密钥和 token）
- 相关错误日志或请求 id（如果有）

#### 管理员上传参考

管理员在有 OpenViking 源码、且能访问远端 OTLP 排查环境的机器上，从仓库根目录运行：

```bash
python tests/upload_offline_trace.py \
  --file /path/to/traces.jsonl
```

上传脚本会读取当前环境的 `ov.conf` 作为**上传目标配置**，因此该配置里的 trace exporter 必须是远端 OTLP，例如：

```json
{
  "server": {
    "observability": {
      "traces": {
        "enabled": true,
        "protocol": "grpc",
        "tls": {
          "insecure": true
        },
        "endpoint": "otel-collector:4317",
        "service_name": "openviking-server",
        "headers": {}
      }
    }
  }
}
```

如果当前 `ov.conf` 不是上传目标配置，请准备一个单独的上传配置，并通过 `--config` 指定：

```bash
python tests/upload_offline_trace.py \
  --file /path/to/traces.jsonl \
  --config /path/to/upload-ov.conf
```

默认会按从旧到新的顺序一并上传轮转文件（例如 `traces.jsonl.2`、`traces.jsonl.1`、`traces.jsonl`）。如果只想上传当前文件：

```bash
python tests/upload_offline_trace.py \
  --file /path/to/traces.jsonl \
  --no-include-rotated
```

上传成功后，脚本会打印本次上传的 trace id 列表；管理员可结合用户提交的 `trace_id` 或复现时间段继续排查：

```text
Uploaded:
  batches: 12
  spans: 345
  trace_ids: 3
    0123456789abcdef0123456789abcdef
    ...
```

## 用 `/metrics` 做时序观测

`/metrics` 是 OpenViking 面向 Prometheus 抓取模型提供的时序指标端点，适合回答这类问题：

- 最近一段时间 HTTP 请求量是不是突然升高了
- 某个接口或操作的错误率是不是在持续上升
- 请求耗时分布是否变差
- 队列是否开始堆积
- 关键依赖、探针或模型提供方是否进入不健康状态

和前面的 `observer/*` 相比，`/metrics` 更适合看**趋势、聚合和告警**；而 `observer/*` 更适合人工查看某一时刻的瞬时状态。

和前面的 `telemetry` 相比，`/metrics` 关注的是**聚合后的时间序列**；`telemetry` 关注的是**某一次请求内部到底发生了什么**。

### 快速开启 metrics

`/metrics` 默认是关闭的：当指标体系未启用时，访问会返回 `404`，并提示 `Prometheus metrics are disabled.`。

开启方式不需要完整配置，只需要在 `ov.conf` 的 `server` 段打开总开关即可。

**最小配置（推荐）**

在 `~/.openviking/ov.conf`（或你启动时通过 `--config` 指定的路径）里加入：

```json
{
  "server": {
    "observability": {
      "metrics": {
        "enabled": true
      }
    }
  }
}
```
改完配置后需要**重启 OpenViking Server** 才会生效。

### observability 配置层级

OpenViking 将信号级别的可观测性配置统一放在 `server.observability` 下：

- `server.observability.metrics`：metrics 子系统与 exporter 配置
- `server.observability.traces`：trace 导出配置
- `server.observability.logs`：log 导出配置
- `server.observability.dump_body`：把 HTTP 请求/响应 body（按 content-type 过滤、按字节截断）作为属性挂到当前 trace span 上，便于在 trace UI 中调试。默认关闭，因为 body 可能含密钥/高基数内容
- `server.observability.usage_audit`：按请求记录用量/成本审计日志，使用 SQLite 存储。`sqlite_path` 可覆盖数据库位置（多实例部署时设为每实例独立的本地路径）；`timezone` 控制时间戳的时区本地化。默认开启

示例：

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

说明：

- `headers` 用于给 OTLP exporter 透传自定义请求头或 gRPC metadata。
- 常见场景包括直连需要额外鉴权头的 OTLP 后端；请只配置 header key/value，不要把敏感值写入日志或截图中。
- 对 `traces`、`logs` 和 `metrics.exporters.otel` 三条链路，`headers` 的配置方式保持一致。
- 当 `protocol="grpc"` 时，`headers` 会作为 gRPC metadata 发送，key 需要使用小写形式，例如 `x-byteapm-appkey`；该限制不适用于 `protocol="http"`。

完整字段、支持范围和更多示例见：

- [指标](../concepts/12-metrics.md) 

### 直接访问 `/metrics`

启用后，`/metrics` 是无需认证的抓取端点：

```bash
curl http://localhost:1933/metrics
```

如果你的部署环境通过网关、反向代理或服务发现层对 `/metrics` 做了保护，则应按部署方式附加鉴权。

### Prometheus 抓取示例

最常见的使用方式是让 Prometheus 定时抓取：

```yaml
scrape_configs:
  - job_name: openviking
    metrics_path: /metrics
    static_configs:
      - targets: ["localhost:1933"]
```

### 在 Grafana 中导入和查看 Dashboard

如果你已经让 Prometheus 成功抓取 `/metrics`，下一步最常见的做法就是在 Grafana 中导入 OpenViking 的 demo dashboard。

**第 1 步：先确认 Prometheus 已经抓到 `/metrics`**

在导入 Grafana dashboard 之前，先确认 Prometheus 数据源里已经能查到 OpenViking 指标。最简单的判断方式是：

- 在 Prometheus UI 里执行 `openviking_http_requests_total`
- 或执行 `openviking_service_readiness`
- 返回时间序列说明抓取正常；各面板还需要对应指标产生样本，且筛选条件匹配

如果这一步没有数据，先回到上面的 Prometheus 抓取配置，确认 `targets`、`metrics_path` 和网络连通性。

**第 2 步：在 Grafana 导入官方 demo dashboard**

OpenViking 仓库里已经提供了可直接导入的 dashboard JSON：

- [openviking_demo_dashboard.json](https://github.com/volcengine/OpenViking/blob/main/examples/grafana/openviking_demo_dashboard.json)
- [openviking_token_demo_dashboard.json](https://github.com/volcengine/OpenViking/blob/main/examples/grafana/openviking_token_demo_dashboard.json) （注意，该 dashboard 依赖 `tim012432-calendarheatmap-panel` grafana 插件，需要先安装才能正常工作）

导入步骤可以按下面做：

1. 登录你的 Grafana。
2. 在左侧菜单进入 `Dashboards`。
3. 点击右上角的 `New` 或 `Import`。
4. 选择上传 JSON 文件，或把上面链接对应文件的内容粘贴进去。
5. 在导入页面选择 Prometheus 作为数据源。
6. 点击 `Import` 完成导入。

如果导入后面板为空，通常优先检查两件事：

- Grafana 绑定的数据源是不是正确的 Prometheus
- Prometheus 里是否真的已经抓到了 `openviking_*` 指标

**第 3 步：打开 dashboard 后重点看什么**

接入之后，通常就可以在 Grafana 里重点观察这些指标族对应的面板：

- `openviking_http_*`：HTTP 请求量、耗时、inflight
- `openviking_operation_*`：结构化操作的成功率和耗时
- `openviking_queue_*`：队列处理量、积压和执行中数量
- `openviking_*_readiness`：依赖与探针健康状态

**第 4 步：最终效果长什么样**

导入成功后，你最终会看到一个以 OpenViking 请求、队列、探针、模型调用和系统状态为主的总览 dashboard。效果示意可以参考：

- [grafana-demo-dashboard.png](/grafana-demo-dashboard.png)

这张图可以帮助你快速确认“导入后的面板布局是不是正常”。如果你的 dashboard 基本结构和它一致，但局部面板没有数据，通常说明是对应指标当前没有产生样本，或者筛选条件与实际流量不匹配。

### 如何理解常见标签

排查看板时，最常见的几个标签是：

- `account_id`：租户维度标签。只在受控白名单指标上开启，未识别请求会被归到 `__unknown__`，超出活跃租户预算时会落到 `__overflow__`
- `route`：HTTP 路由模板，例如 `/api/v1/search/find`
- `status`：请求或阶段状态，例如 `200`、`ok`、`error`
- `valid`：当前样本是否是本次成功刷新得到的有效值；`valid="0"` 通常表示失败回退值或 stale fallback

### 什么时候看 `/metrics`，什么时候看别的入口

- 看服务是否整体健康、哪个组件当前不通：先看 `/health` 和 `observer/*`
- 看资源是否真的落库、向量是否真的写进去：看 `ov tui`
- 看某一次具体请求为什么慢、token 花在哪、资源处理卡在哪个阶段：看 `telemetry`
- 看一段时间内请求量、错误率、时延是否持续恶化：看 `/metrics`

## 可选事件上报

在 `ov.conf` 中将 `server.observability.reporting.enabled` 设置为 `true`，并通过
`server.observability.reporting.file_log.path` 指定 JSONL 文件路径。事件上报默认关闭。
开启时如果无法初始化日志文件，记录错误并跳过 Dashboard 事件上报。

包括空间和成员变更在内的事件先进入内存队列，再由后台线程写入和轮转。
`server.observability.reporting.telemetry.queue_capacity` 默认是 `1024`。
上报器记录写入失败和丢弃数量，业务调用可继续执行。停止服务时可预留优雅退出时间，
等待队列处理完成。

`space_change` 和 `membership_change` 的 `change_type=deleted` 对应首次保存删除标记。
后台清理及其重试沿用该标记，删除事件只生成一次。

逐次模型用量单独设置 `server.observability.reporting.telemetry.execution`。
将 `enabled` 设为 `true` 并为 `path` 指定独立的 JSONL 文件。
该写入器默认关闭，独立队列的 `queue_capacity` 默认为 1024。
默认使用独立采集目标。复用已有采集通道时，需先启用原文件上报，将
`execution.reuse_metric_ingest` 设为 `true`，并使 `execution.path` 与原文件路径相同。
两个写入器使用独立队列和相同轮转配置。按事件名分开统计，避免重复累计同一模型调用。
`producer_shard`、`producer_seq`、`producer_dropped` 和 `producer_failed` 可用于排查写入缺口，序号连续无法证明整日覆盖。
它只输出 `model_execution_usage`。聊天调用成功但缺少用量时，记录
`usage_status=missing` 和 `call_count=1`，旧文件不会新增 `vlm_call`。
Token 汇总只累加已知用量，全部未知时
保留 `null`。`resources` 和 `agent` 范围内的新文件通过 `first_contributor_user_id`
记录创建文件的用户。

方舟聊天与向量适配器在每次 SDK 调用前生成 `execution_id`。重投沿用原 ID，应用层重试生成新 ID。SDK 内部透明重试无法单独识别。其他来源回退到事件 ID，使用 `execution_id_source=event` 标记。先按租户、库、执行命名空间和执行 ID 取最新修订再汇总。仅采信方舟响应中带六位或八位数字版本后缀的模型名，接入点和未解析别名保留缺失。向量调用返回 `cache_status=not_applicable`，聊天调用区分已知零、缺失及非法值。逐次事件优先使用实际调用点的 `usage_purpose`，`purpose_source` 区分 `call_site`、`inferred` 和 `unknown`。Compile 触发的摘要仍按摘要归因，缺少明确用途时保留 `compile_subcall` 作为推断。已知空间记为 `space`，只有受信任的系统任务在库已知、空间缺失时才可记为 `library_system`。其他无法确认归属的事件标记为 `unknown`。

部署可在 `reporting.telemetry.deployment` 中设置 `account_id`、`resource_id` 和 `region`。
`OV_METRICS_ACCOUNT_ID`、`OV_RESOURCE_ID` 和 `OV_REGION` 仍可用作后备值。
原始数据空间和成员保留为 `ov_account_id`、`ov_user_id`。实际选中的 VLM／Embedding 凭据
将 `cost_bearer`（`ov`、`customer` 或 `unknown`）带入成功及失败调用事件。候选凭据切换时
使用当次凭据的归属，缺少归属时记录 `unknown`。上报不包含原文、提示词或 API Key。

共享记忆批处理根据本批输入请求确定上报归属，不使用长期存活的定时协程继承的旧请求。
多个提交共用的模型调用只上报一次，通过 `source_task_ids` 保留已知来源任务；无法确定
唯一归属时，`task_id`、`request_id` 为空。不能将这次调用展开为多条，也不能把整次 Token
用量重复计到每个来源任务。文件变更能明确匹配输入操作时，恢复该操作的完整任务来源；
真正合并多个任务的写入也采用上述多来源表达。空间和成员身份仍来自本批请求上下文。
资源增量重新导入的删除路径也会在计划删除成功后上报删除事件。

空间级模型凭据通过 ROOT 的配置接口下发或轮换时，`cost_bearer` 与该凭据一同保存，
并传递到实际 VLM／Embedding 客户端。模型配置章节仍只允许 ROOT 修改，空间管理员
和普通成员不能通过配置接口指定费用归属。

`ov.conf` 示例

```json
{
  "server": {
    "observability": {
      "reporting": {
        "enabled": true,
        "file_log": {"path": "/var/log/metric_logs/dashboard.jsonl"},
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

每行包含一个 JSON 事件。将日志采集器指向当前文件和轮转副本。
`server.observability.reporting.file_log` 可设置轮转间隔、备份数量和文件权限。
修改配置后需重启 OpenViking。

在 POSIX 系统上，新建日志目录（包括缺失的中间目录）默认使用 `0700`，日志文件默认
使用 `0600`。文件在首次创建时就限制权限，轮转新建及其他 worker 重新打开文件时沿用
同样的限制；重新打开已有当前文件也会收紧其权限。实现不会修改进程的全局 umask，
新建目录的权限可能被部署方 umask 进一步收紧。

默认仅服务用户及具有相应权限的采集器可读。如果采集器使用独立用户，部署方可以预先
建立服务与采集器共享的专用日志组及目录，并在 `server.observability.reporting.file_log` 中将 `directory_mode` 设置为 `"0750"`、
`file_mode` 配置为 `"0640"`；通过目录的 setgid 确保轮转新文件继承该专用组。文件只允许
`0600`、`0640`，目录只允许 `0700`、`0750`，禁止向其他本机用户开放读取权限。
已有父目录不会被自动 chmod，以免改变共享目录；升级时需由部署方检查已有目录和历史
轮转文件的权限。Windows 上的访问范围由部署方配置的 ACL 控制。

## 相关文档

- [使用 Prometheus 和 Grafana 查看 OpenViking 指标](11-grafana-prometheus.md) - 从 `/metrics` 到 Prometheus、Grafana dashboard 的完整操作流程
- [使用真实问答验证 Vikingbot 指标](12-vikingbot-metrics-validation.md) - 用 `/bot/v1/chat`、`/bot/v1/feedback` 和真实 follow-up 场景校验反馈与 outcome 指标
- [部署](03-deployment.md) - 服务器设置
- [认证](04-authentication.md) - API Key 设置
- [操作级 Telemetry 参考](07-operation-telemetry.md) - 请求级结构化追踪
- [系统 API](../api/07-system.md) - 系统与 observer 接口参考
- [指标](../concepts/12-metrics.md) - 时序指标与配置

V2 模型事件通过 `input_status`、`output_status`、`cache_status` 分别记录输入、输出和缓存的完整性。明确返回零时为 `complete`，未提供为 `missing`，无效计数为 `invalid`。Embedding 的输出与缓存为 `not_applicable`。一次调用失败时，保留已知用量，缺失分项不补零。旧版日志里没有来源标记的失败零值无法仅靠历史记录判断是否为真实用量。
