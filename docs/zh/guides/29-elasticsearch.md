# 用 Elasticsearch 作为向量库（7.17+）

OpenViking 可以把 context collection 放在 Elasticsearch 里。这篇说明这个后端能做什么、刻意不做什么，以及 7.17 集群怎么配。

## 前提

- Elasticsearch **7.17 及以上**（8.x 也能用，后端只用两代都稳定的 API）。OpenSearch 未验证。
- 稠密向量维度不超过 **4096**（`dense_vector` 的上限）。
- 不支持稀疏向量，`sparse_weight` 必须为 `0`。
- 能访问的 HTTP 地址，认证用 basic auth 或 API key。

后端直接走 `httpx` 发 HTTP，不需要额外装 Python 包，也不要求客户端版本跟服务端对齐。

## 配置

```json
{
  "storage": {
    "vectordb": {
      "backend": "elasticsearch",
      "name": "context",
      "dimension": 1024,
      "distance_metric": "cosine",
      "elasticsearch": {
        "hosts": ["https://es.internal:9200"],
        "username": "openviking",
        "password": "changeme",
        "index_type": "hnsw",
        "m": 16,
        "ef_construction": 100,
        "refresh": "wait_for"
      }
    }
  }
}
```

| 字段 | 默认值 | 说明 |
|------|--------|------|
| `hosts` | `["http://127.0.0.1:9200"]` | 前一个地址连不上时按顺序尝试 |
| `username` / `password` | - | basic auth，必须成对出现 |
| `api_key` | - | `Authorization: ApiKey …`，与 basic auth 互斥 |
| `verify_certs` | `true` | 仅自签测试集群可设 `false` |
| `ca_certs` | - | TLS 的 CA 证书路径 |
| `request_timeout` | `30` | 秒 |
| `index_type` | `hnsw` | `hnsw` 建图索引；`flat` 精确打分每个候选 |
| `m`、`ef_construction` | `16`、`100` | HNSW 建索引参数 |
| `number_of_shards` / `number_of_replicas` | `1` / `0` | 索引设置 |
| `refresh` | `wait_for` | `wait_for` 让写入返回前即可见；`false` 适合批量导入，读取最多滞后一个 `index.refresh_interval` |
| `max_result_window` | `10000` | 要和索引设置一致；超过会报错，不会静默截断 |

collection 就是一个 Elasticsearch 索引，所以名字必须是合法索引名：小写，不含 `/ \ * ? " < > | , # :`，不以 `_`、`-`、`+` 开头。schema、描述、索引参数这些元数据放在配套的 `<collection>__ov_meta` 索引里，collection 使用期间不要删它。

## 能用的能力

- `cosine`、`l2`、`ip` 三种度量的稠密检索，底层是 `dense_vector` 加 `script_score` 的预置相似度函数。
- 常规过滤都能用：账号与 ACL 条件、带相对深度的路径范围、标签列表、时间范围、`must_not`、keyword 字段的 `contains`。
- 标量排序、count、分组 count、读取、局部更新、删除。
- 存在 `content` 字段上的 BM25 关键词检索，`search_type: keywords` 走这条路。

## 取舍

**过滤发生在图检索之后。** Elasticsearch 7.x 没有带 filter 的 `knn` 检索（8.0 才有），HNSW 先召回候选，再由 filter 裁剪。过滤器很窄时（单个账号、很小的路径范围），即使还有更多命中，也可能返回不满 `limit` 条。这种场景把 `index_type` 设成 `flat`：全量精确打分，过滤器作用到每一篇文档，代价是全表扫描。

**没有稀疏向量。** 8.11 之前 `dense_vector` 是唯一的向量类型，`sparse_weight > 0` 在配置校验阶段就会被拒。稠密加稀疏的混合检索得换后端。

**没有服务端 grep。** grep 仍然走文件系统：OpenViking 的 grep 是对原始文本做正则，分过词的 Elasticsearch text 字段答不准。`content` 只服务 BM25。

**没有时间衰减排序。** 这个后端不接受 `events_time_decay_protection`，融合逻辑目前只在 SQL 和 VikingDB 后端实现。

**不支持 item 声明。** `as_item`／`catalog_execute` 依赖 VikingDB 的 item collection，在这个后端上会明确报错。

**写入是近实时可见。** 默认 `refresh: wait_for`，每次写入等下一次 refresh 再返回，可见性有保证，但单次写入最多多花一个 `index.refresh_interval`。批量导入可以设 `refresh: false`，批量写入范围结束时适配器会 refresh 一次。

**改 ANN 参数要新建 collection。** 相似度度量与 HNSW 参数写在 Elasticsearch mapping 里，改 `index_type`、`m`、`ef_construction` 或 `distance_metric` 会直接报错，而不是悄悄混用不同的向量空间。需要时新建 collection 重新灌数据。

## 迁移

后端由 `storage.vectordb.backend` 按部署选择。已有向量不会自动搬过去：要么从旧后端导出（`ovpack` 导出带 `--include-vectors`）再导入新 collection，要么重新 embedding 源数据。

## 验证

```bash
curl -s "$ES/_cat/indices/context*?v"
curl -s "$ES/context/_mapping?pretty" | head -40
```

mapping 里应该能看到配好维度和相似度的 `dense_vector` 字段，以及 `content` text 字段。
