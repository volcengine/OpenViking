# 用 Elasticsearch 作为向量库（8.0+，9.0）

OpenViking 可以把 context collection 放在 Elasticsearch 里。这篇说明这个后端能做什么、刻意不做什么，以及怎么配。内容按 Elasticsearch **9.0** 写，8.x 用的是同一套 `knn` 接口，也能跑。

## 环境要求

- Elasticsearch **8.0 及以上**，连接时拒绝 5.x/7.x。7.x 只能在图检索之后做过滤，账号或路径范围很窄时会返回不满一页，因此不作为向量库支持。
- 可用的 `index_type` 跟服务端版本走：`hnsw` 8.0 起，`int8_hnsw` 8.12 起，`flat` 8.13 起，`bbq_hnsw` 8.18 起。默认是 `bbq_hnsw`，所以 8.0–8.17 的集群要显式写 `index_type`（`hnsw`、`int8_hnsw` 或 `flat`）。建 collection 前先查版本，不够直接报错并说明要哪个版本，不会建到一半。
- 稠密向量要能放进 `dense_vector`：最多 **4096** 维。
- 只支持稠密向量：8.11+ 的 `sparse_vector` 类型没有接，`sparse_weight` 必须为 `0`。
- 可访问的 HTTP 地址，basic auth 或 API key 二选一。

后端用 `httpx` 直接走 HTTP，不引入 elasticsearch 客户端包，也不用管客户端版本和服务端版本对不对应。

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
        "index_type": "bbq_hnsw",
        "m": 16,
        "ef_construction": 100,
        "num_candidates": 200,
        "refresh": "wait_for"
      }
    }
  }
}
```

| 字段 | 默认值 | 说明 |
|------|--------|------|
| `hosts` | `["http://127.0.0.1:9200"]` | 按顺序重试，前一个不通就换下一个 |
| `username` / `password` | - | basic auth，必须成对出现 |
| `api_key` | - | `Authorization: ApiKey …`，与 basic auth 互斥 |
| `verify_certs` | `true` | 只有自签测试集群才设 `false` |
| `ca_certs` | - | TLS 用的 CA 证书路径 |
| `request_timeout` | `30` | 秒 |
| `index_type` | `bbq_hnsw` | 直接写成 `dense_vector` 的 `index_options.type`，可选 `bbq_hnsw`、`int8_hnsw`、`hnsw`、`flat`，见下面的「索引类型」 |
| `m`、`ef_construction` | `16`、`100` | HNSW 建图参数，`flat` 用不上 |
| `num_candidates` | 不设 | 每个分片的 kNN 候选数，不设时用 Elasticsearch 的 `1.5 * k`。过滤很窄又在意召回时调大 |
| `number_of_shards` / `number_of_replicas` | `1` / `0` | 索引设置 |
| `refresh` | `wait_for` | `wait_for` 写完即可读；`false` 适合批量导入，读会滞后到下一次 refresh |
| `max_result_window` | `10000` | 要和索引设置一致，超出直接报错而不是静默截断 |

collection 就是 Elasticsearch 索引，所以名字必须是合法索引名：小写，不含 `/ \ * ? " < > | , # :`，不能以 `_`、`-`、`+` 开头。schema、描述、索引参数这些元数据放在配套的 `<collection>__ov_meta` 索引里，使用期间不要删。

## 能做什么

- 向量检索：`cosine`、`l2`、`ip` 三种度量，统一走顶层 `knn`。`knn` 的 `filter` 在遍历过程中生效，所以账号或路径过滤命中很少时也能返回完整一页。
- OpenViking 的常规过滤：账号/ACL 条件、带相对深度的 PathScope、标签列表、时间范围、`must_not`、keyword 字段的 `contains`。
- 标量排序、计数、分组计数、fetch、部分更新、删除。
- 对存下来的 `content` 字段做 BM25 关键词检索，`search_type: keywords` 也走它。

每次向量检索都显式带 `k = offset + limit` 和 `num_candidates`，返回后在本地丢掉前 `offset` 条。超过 `max_result_window`（默认 10000，也是 Elasticsearch 的 kNN 上限）的分页会报错，不会静默截断。

## 索引类型

`index_type` 就是 Elasticsearch 的 `index_options.type`，建索引时写进 mapping，之后改不了。目前支持四个：

| `index_type` | 形态 | 内存 | 最低版本 |
|---|---|---|---|
| `hnsw` | float HNSW 图 | 1x | 8.0 |
| `int8_hnsw` | HNSW + 8 位标量量化 | 1/4 | 8.12 |
| `flat` | 不建图，暴力精确检索 | 1x | 8.13 |
| `bbq_hnsw` | HNSW + 二值量化，默认值 | 1/32 | 8.18 |

默认 `bbq_hnsw`：它把每个维度压到 1 bit，内存降到大约 1/32，是数据量大、内存吃紧时最划算的选项，代价是召回会低一点，用 `num_candidates` 能找回一部分。不在意内存、要最高召回就显式写 `hnsw`；`int8_hnsw` 在中间（约 1/4 内存，召回损失很小，也是 9.0 给 float 向量用的默认）；`flat` 走精确检索，召回是 1.0，代价随数据量线性增长。

`bbq_hnsw` 有个硬限制：向量维度至少 64。维度小于 64 的模型（比如一些小的本地 embedding）要显式改成 `hnsw` 或 `flat`，否则配置阶段就报错。

量化不是白拿的：Elasticsearch 对量化字段默认在查询时多取 3 倍候选、再用原始 float 向量重排，所以 `num_candidates` 仍是主要的召回旋钮，过滤很窄时继续往上加。

## 分数

`_score` 是 Elasticsearch 的 kNN 分数，不是原始相似度：`cosine` 是 `(1 + cosine)/2`，`ip` 是 `(1 + dot)/2`，`l2` 是 `1 / (1 + l2²)`。四个索引类型都一样，`flat` 也是这个口径。排序和直接用相似度打分一致，但绝对值落在 0-1 区间，别直接套用从其他后端标定出来的阈值。

## 取舍

**flat 是精确扫描。** `index_type: flat` 不建图，kNN 会扫过全部候选并精确打分，召回是 1.0，代价随数据量线性增长。几万条以内、或者精确性比延迟重要时用它；过滤后只剩几千条的场景也常常比 HNSW 快。

**量化是默认路线。** 这个后端默认用 `bbq_hnsw`，内存只有 float HNSW 的大约 1/32。在意召回（比如短文本、区分度低的向量）就用 `int8_hnsw` 或 `hnsw`；换类型属于改 mapping：新建 collection 重新导入。

**旧版默认值变了。** 早先的版本默认 `hnsw`，之前用它建过的 collection 现在打开会报 index_type 不一致，把配置显式写成 `index_type: hnsw` 就能继续用。

**没有稀疏向量。** 稠密加稀疏的混合检索得换后端，`sparse_weight > 0` 在配置阶段就会被拒。

**没有服务端 grep。** `grep` 继续走文件系统：OpenViking 的 grep 是对原文跑正则，分过词的 ES 字段给不出精确结果。`content` 只用于 BM25。

**没有时间衰减排序。** 这个后端拒绝 `events_time_decay_protection`，融合逻辑目前只在 SQL 和 VikingDB 后端实现。

**没有 item 声明。** `as_item` / `catalog_execute` 依赖 VikingDB 的 item collection，在这个后端上会明确报错。

**写入近实时。** 默认 `refresh: wait_for`，每次写等到下一次 refresh，可见延迟有上界，但单次写入最多花掉一个 `index.refresh_interval`。批量导入用 `refresh: false`，adapter 会在批量范围结束时 refresh 一次。

**改 ANN 参数要新建 collection。** `index_type`、`m`、`ef_construction`、`distance_metric` 都写在 mapping 里，改这些配置会被识别为和已有 collection 不一致并直接报错，不会悄悄混用不同的向量空间；新建 collection 再重建。

**超时表现为 429。** Elasticsearch 9.0 把部分服务端超时从 5xx 改成 429。adapter 统一报成 `ElasticsearchError`，按可重试处理。

## 迁移说明

Elasticsearch 只能读上一大版本创建的索引：9.0 打不开 7.x 建的索引，7.x 升 9.0 也要先过 8.x（或 reindex）。所以在 7.x 集群上建过的 collection，到 9.0 上要重建。

后端通过 `storage.vectordb.backend` 按部署选择。已有向量不会自动搬：从旧后端导出（`ovpack` 导出加 `--include-vectors`）再导入新 collection，或者重新 embedding。

## 验证

```bash
curl -s "$ES/_cat/indices/context*?v"
curl -s "$ES/context/_mapping?pretty" | head -40
```

mapping 里应该能看到 `dense_vector` 字段带着配置的维度、相似度和 `index_options.type`（等于你选的 `index_type`），以及 `content` text 字段。
