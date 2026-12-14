# 使用 Prometheus 和 Grafana 查看 OpenViking 指标

将 OpenViking 的 `/metrics` 端点接入 Prometheus 与 Grafana：

```text
OpenViking -> /metrics -> Prometheus -> Grafana
```

**前置条件**：已安装 OpenViking Server、Docker 与 Docker Compose，且已知服务端监听端口。下文示例使用 `30300` 端口（OpenViking 默认端口为 `1933`），请将抓取目标与实际端口保持一致。

## 1. 启用并验证 `/metrics`

将最小指标配置合并到 `~/.openviking/ov.conf`，然后重启 OpenViking Server：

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

启动（或重启）服务端并确认已暴露 `openviking_*` 指标：

```bash
openviking-server doctor
openviking-server --port 30300
curl http://localhost:30300/metrics | head -n 10
```

正常输出包含类似以下内容：

```text
# HELP openviking_http_requests_total OpenViking metric.
# TYPE openviking_http_requests_total counter
openviking_http_requests_total{method="POST",route="/api/v1/search/find",status="200"} 12
```

若返回 `Prometheus metrics are disabled.`，请确认 `ov.conf` 已生效且服务端已重启。

## 2. 使用 Docker Compose 快速启动

在仓库根目录任选以下一套 Compose 启动（两套均使用宿主机端口 `30909` 和 `13000`，仅启动其中一套）：

| 方案 | Compose 与抓取配置 | 适用场景 | Prometheus 目标 / Grafana 数据源 |
| --- | --- | --- | --- |
| **通用方案** | `examples/grafana/docker-compose.yml`、`prometheus.yml`、`grafana/provisioning/*` | OpenViking 监听 `0.0.0.0` | `host.docker.internal:30300` / `http://prometheus:9090` |
| **Linux localhost** | `examples/grafana/docker-compose.localhost.yml`、`prometheus.localhost.yml`、`grafana/provisioning-localhost/*` | Linux 上保持 OpenViking 仅监听 `127.0.0.1` | `127.0.0.1:30300`（宿主机网络）/ `http://127.0.0.1:30909` |

```bash
# 方案 A：通用方案（OpenViking 监听 0.0.0.0）
docker compose -f examples/grafana/docker-compose.yml up -d

# 方案 B：Linux localhost（OpenViking 保持监听 127.0.0.1）
docker compose -f examples/grafana/docker-compose.localhost.yml up -d
```

- **访问地址**：Prometheus `http://localhost:30909`，Grafana `http://localhost:13000`（演示凭据 `admin` / `admin`）。
- **自动加载**：两套方案均自动配置 Prometheus 数据源，并在 Grafana 的 `OpenViking` 文件夹下加载演示看板与 `OpenViking - Feedback Baseline`。
- **安全说明**：示例使用默认 `admin/admin` 凭据，且 localhost 方案中 Prometheus 仍监听 `0.0.0.0`。仅本地使用时，请绑定回环地址（`--web.listen-address=127.0.0.1:30909`、`GF_SERVER_HTTP_ADDR=127.0.0.1`）或限制网络访问。Dev 模式应保持监听回环地址；修改 OpenViking 监听地址前请先阅读 [认证](04-authentication.md)。
- **端口修改**（Linux localhost）：若 `30909` 或 `13000` 被占用，修改 `docker-compose.localhost.yml` 中的 `--web.listen-address` 与 `GF_SERVER_HTTP_PORT`，并同步更新 `examples/grafana/grafana/provisioning-localhost/datasources/prometheus.yml` 中的地址。

已有 Prometheus 与 Grafana 环境时，直接将下方抓取任务加入现有 Prometheus，并在 Grafana 添加 Prometheus 数据源后手动导入看板 JSON 即可。

## 3. Prometheus 抓取配置

`examples/grafana/prometheus.yml`（通用 Compose 方案）：

```yaml
global:
  scrape_interval: 15s

scrape_configs:
  - job_name: openviking
    metrics_path: /metrics
    static_configs:
      - targets: ["host.docker.internal:30300"]
```

`examples/grafana/prometheus.localhost.yml`（Linux localhost 方案；使用默认端口时把 `30300` 改为 `1933`）：

```yaml
global:
  scrape_interval: 15s

scrape_configs:
  - job_name: openviking
    metrics_path: /metrics
    static_configs:
      - targets: ["127.0.0.1:30300"]
```

- Prometheus 在容器内运行、OpenViking 在宿主机运行时使用 `host.docker.internal:<port>`（Linux Docker 不可用时改用宿主机实际 IP）。
- 两者都在宿主机运行时使用 `localhost:<port>`。

修改抓取目标后重启 Prometheus（不再使用时可用 `down` 停止整套栈）：

```bash
docker compose -f examples/grafana/docker-compose.yml restart prometheus
# 或 Linux localhost 方案：
docker compose -f examples/grafana/docker-compose.localhost.yml restart prometheus
```

## 4. 内置 Dashboard 与验证

仓库在 `examples/grafana/` 目录下提供可直接导入的 Grafana 看板：

- `examples/grafana/openviking_demo_dashboard.json`：HTTP（`openviking_http_*`）、操作（`openviking_operation_*`）、队列（`openviking_queue_*`）、探针（`openviking_*_readiness`）与模型基础总览。
- `examples/grafana/openviking_feedback_baseline_dashboard.json`：`OpenViking - Feedback Baseline`，用于查看 `openviking_feedback_*` 与 `openviking_feedback_channel_*`（Compose 自动加载）。
- `examples/grafana/openviking_token_demo_dashboard.json`：Token 统计看板（需先安装 `tim012432-calendarheatmap-panel` 插件）。

![OpenViking Grafana 演示看板](/grafana-demo-dashboard.png)

**手动导入步骤（未使用 Compose 自动加载时）：**

1. 进入 Grafana 左侧 **Dashboards** → 点击右上角 **New** / **Import**。
2. 上传对应看板 JSON 文件。
3. 选择 Prometheus 数据源并点击 **Import**。

**推荐排查顺序**：先看就绪度与探针面板，再看 HTTP 与操作错误率/时延趋势，随后看队列积压，最后按 `account_id`、`route` 或 `status` 缩小范围。

**端到端验证清单：**

1. `curl http://localhost:30300/metrics` 返回 `openviking_*` 指标文本。
2. 在 Prometheus（`http://localhost:30909`）中能查到 `openviking_http_requests_total` 或 `openviking_service_readiness`。
3. 在 Grafana（`http://localhost:13000`）中 `Prometheus` 数据源已存在或 **Save & test** 通过。
4. 在 **Explore** 中执行 `rate(openviking_http_requests_total[5m])` 能正常出图。
5. `OpenViking` 文件夹下的看板面板开始显示实时数据。

## 5. 常用 PromQL 查询

在 Grafana **Explore** 中可直接验证以下查询：

```promql
# 每秒请求数
rate(openviking_http_requests_total[5m])

# 按路由与状态码查看请求量
sum by (route, status) (rate(openviking_http_requests_total[5m]))

# P95 HTTP 延迟（聚合分位数必须保留 bucket_schema）
histogram_quantile(0.95,
  sum by (le, route, bucket_schema) (
    rate(openviking_http_request_duration_seconds_bucket[5m])
  )
)

# 队列积压
openviking_queue_pending

# 每秒模型调用数与操作级 Token 速率
rate(openviking_model_calls_total[5m])
rate(openviking_operation_tokens_total[5m])

# 列出当前所有活跃 OpenViking 指标
{__name__=~"openviking_.*"}
```

`rate()` 需要所选时间窗内有多个样本。Feedback 快照 Gauge（即使名称以 `_total` 结尾）应直接查询当前值而非套用 `rate()`，详见 [指标与 Metrics](../concepts/12-metrics.md)。

## 常见问题

### `/metrics` 可访问，但 Prometheus 查不到数据

核对 `prometheus.yml` 中的 `targets`、确认修改后已重启 Prometheus，并查看抓取日志：

```bash
docker compose -f examples/grafana/docker-compose.yml logs prometheus
```

若 Linux 下容器无法访问宿主机，将 `host.docker.internal` 改为宿主机 IP，或改用 `docker-compose.localhost.yml`。

### 宿主机端口冲突（`9090` / `3000` / `30909` / `13000`）

保持容器内端口 `9090`（Prometheus）与 `3000`（Grafana）不变，仅修改宿主机映射端口（如 `-p 30909:9090` / `-p 13000:3000`，或在 `docker-compose.localhost.yml` 中调整宿主机网络监听参数）。

### Grafana 无 OpenViking 指标或面板为空

1. 确认 Grafana 绑定了正确的 Prometheus 数据源，且 Prometheus 内已有 `openviking_*` 序列。
2. 检查 **Dashboards** → `OpenViking` 文件夹确认自动加载生效。
3. 放宽时间范围并核对筛选条件；局部面板为空通常表示对应功能尚无样本。建议先在 **Explore** 中执行基础 PromQL 验证数据。

## 相关文档

- [可观测性与排障](05-observability.md) - 健康探针、`server.observability`、JSONL 上报与离线 Trace
- [指标与 Metrics](../concepts/12-metrics.md) - 四层架构、标签、`bucket_schema` 与完整指标目录
- [Metrics API](../api/09-metrics.md) - `/metrics` 端点参考
- [服务端部署](03-deployment.md) - 服务端部署指南
- [快速开始](../getting-started/02-quickstart.md) - OpenViking 快速上手
