# Elasticsearch as the vector backend (8.0+, 9.0)

OpenViking can keep its context collection in Elasticsearch. This guide covers
what the backend does, what it deliberately does not do, and how to configure
it. It is written against Elasticsearch **9.0**; 8.x servers use the same
`knn` API and work too.

## Requirements

- Elasticsearch **8.0 or newer**; 5.x/7.x are refused at connect time. 7.x can
  only filter *after* the graph walk, which makes narrow ACL or path filters
  return short pages, so it is not offered as a vector store.
- Which `index_type` values exist depends on the server: `hnsw` from 8.0,
  `int8_hnsw` from 8.12, `flat` from 8.13 and `bbq_hnsw` from 8.18. The default
  is `bbq_hnsw`, so an 8.0 - 8.17 cluster has to set `index_type` explicitly
  (`hnsw`, `int8_hnsw` or `flat`). The version is checked before the collection
  is created, so a mapping the cluster cannot take fails immediately instead of
  halfway through.
- Dense embeddings that fit `dense_vector`: at most **4096** dimensions.
- Dense-only: the 8.11+ `sparse_vector` type is not wired up, so
  `sparse_weight` must be `0`.
- Reachable HTTP endpoint with either basic auth or an API key.

The backend talks plain HTTP through `httpx`, so no extra Python package is
needed, and no Elasticsearch client version has to match the server.

## Configuration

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

| Field | Default | Notes |
|-------|---------|-------|
| `hosts` | `["http://127.0.0.1:9200"]` | Tried in order when a host does not answer |
| `username` / `password` | - | Basic auth; must be set together |
| `api_key` | - | `Authorization: ApiKey …`; mutually exclusive with basic auth |
| `verify_certs` | `true` | Set `false` only for a self-signed test cluster |
| `ca_certs` | - | CA bundle path for TLS |
| `request_timeout` | `30` | Seconds |
| `index_type` | `bbq_hnsw` | Written verbatim as the `dense_vector` field's `index_options.type`: `bbq_hnsw`, `int8_hnsw`, `hnsw` or `flat` |
| `m`, `ef_construction` | `16`, `100` | HNSW build parameters; `flat` does not use them |
| `num_candidates` | unset | Per-shard candidate list for kNN; unset uses Elasticsearch's `1.5 * k`. Raise it when filters are narrow and recall matters |
| `number_of_shards` / `number_of_replicas` | `1` / `0` | Index settings |
| `refresh` | `wait_for` | `wait_for` makes writes visible before they return; `false` is faster for bulk import but reads lag by `index.refresh_interval` |
| `max_result_window` | `10000` | Must match the index setting; deeper pagination fails instead of truncating |

Collections are Elasticsearch indices, so the collection name must be a valid
index name: lowercase, no `/ \ * ? " < > | , # :` and no leading `_`, `-` or
`+`. Metadata (schema, description, index parameters) lives in the companion
`<collection>__ov_meta` index; do not delete it while the collection is in use.

## What you get

- Vector search over `cosine`, `l2` and `ip` through the top-level `knn`
  search. Its `filter` is applied **inside** the graph walk, so an ACL or path
  filter that matches a small subset still returns a full page.
- The usual OpenViking filters: account/ACL predicates, path scope with relative
  depth, tag lists, ranges on timestamps, `must_not`, `contains` on keyword
  fields.
- Scalar ordering, counts, grouped counts, fetch, partial update and delete.
- BM25 keyword search over the stored `content` field, which also feeds the
  `search_type: keywords` retrieval mode.

The backend sends `k = offset + limit` and `num_candidates` on every vector
search, and drops the first `offset` hits locally. A page beyond
`max_result_window` (10,000 by default, which is also Elasticsearch's kNN cap)
fails instead of silently truncating.

## Index types

`index_type` is Elasticsearch's own `index_options.type`. It is part of the
mapping, so it is fixed for the lifetime of a collection. Four types are
supported:

| `index_type` | Shape | Memory | Minimum server |
|---|---|---|---|
| `hnsw` | float HNSW graph | 1x | 8.0 |
| `int8_hnsw` | HNSW over 8-bit quantized vectors | 1/4 | 8.12 |
| `flat` | no graph, exact brute-force kNN | 1x | 8.13 |
| `bbq_hnsw` | HNSW over binary-quantized vectors, the default | 1/32 | 8.18 |

`bbq_hnsw` is the default: one bit per dimension cuts memory to roughly 1/32,
which is the cheapest way to keep large collections in RAM; recall drops a
little, and `num_candidates` buys part of it back. Use `hnsw` when recall matters
most and memory is not the constraint, `int8_hnsw` for a middle ground (about
a quarter of the memory, very little recall loss, and the type Elasticsearch 9
itself picks for `float` vectors), and `flat` when you need exact answers.

`bbq_hnsw` has one hard limit: at least 64 dimensions. Models below that (some
small local embedders) have to set `hnsw` or `flat` explicitly, otherwise
configuration fails.

Quantization is not free: Elasticsearch already oversamples quantized fields 3x
at query time and re-scores with the raw float vectors, so `num_candidates` stays
the recall knob; keep raising it when filters are narrow.

## Scores

`_score` is Elasticsearch's kNN score, not the raw similarity: `(1 + cosine)/2`
for `cosine`, `(1 + dot)/2` for `ip`, and `1 / (1 + l2²)` for `l2`. All four
index types use that scale, `flat` included. Ordering is the same as scoring with
the similarity function directly, but absolute values live on a 0-1 scale, so do
not copy thresholds calibrated on another backend.

## Trade-offs

**Index types scan or graph.** `index_type` decides the shape: `hnsw`,
`int8_hnsw` and `bbq_hnsw` build a graph, `flat` does not. `flat` scores every
candidate exactly (recall 1.0) at a cost that grows with the collection, so use
it for small collections, when exactness matters more than latency, or when a
filter leaves only a few thousand vectors.

**Quantization is the default.** This backend indexes with `bbq_hnsw`, about
1/32 of the memory of a float HNSW graph. Pick `int8_hnsw` or `hnsw` when recall
matters more (short texts, embeddings with little separation). Changing the type
is a mapping change: create the collection with the type you want and re-import.

**The default changed.** Earlier builds defaulted to `hnsw`, so a collection
created with that default now reports an index_type mismatch; set
`index_type: hnsw` explicitly to keep using it.

**No sparse vectors.** Hybrid dense+sparse retrieval needs another backend;
`sparse_weight > 0` is rejected at configuration time.

**No server-side grep.** `grep` keeps the filesystem engine: OpenViking's grep
is a regex over raw text, which an analyzed Elasticsearch field cannot answer
exactly. `content` is stored for BM25 only.

**No time-decayed ranking.** `events_time_decay_protection` is rejected for
this backend; the fusion contract is currently implemented for the SQL and
VikingDB backends.

**No item declarations.** `as_item` / `catalog_execute` need the VikingDB item
collection. Creating items on this backend fails with a clear error.

**Near-real-time writes.** With the default `refresh: wait_for` each write waits
for the next refresh, which bounds visibility latency but costs up to
`index.refresh_interval` per write. Use `refresh: false` for bulk imports; the
adapter refreshes once when the bulk ingest scope closes.

**ANN changes need a new collection.** The similarity metric and HNSW
parameters are part of an Elasticsearch mapping. Changing `index_type`, `m`,
`ef_construction` or `distance_metric` for an existing collection fails instead
of silently mixing vector spaces; create a new collection and reindex.

**Timeouts surface as 429.** Elasticsearch 9.0 answers some server-side
timeouts with 429 instead of 5xx. The adapter reports both as
`ElasticsearchError`; treat them as retryable.

## Migration notes

Elasticsearch reads indices from the previous major version only: a 9.0
cluster cannot open an index created by 7.x, and upgrading 7.x to 9.0 has to go
through 8.x (or a reindex). A collection that was created on a 7.x cluster
therefore has to be recreated on the 9.0 cluster.

The backend is selected per deployment through `storage.vectordb.backend`.
Existing vectors are not copied automatically: export them from the old backend
(see the `ovpack` export with `--include-vectors`) and import them into the new
collection, or re-embed the source context.

## Verifying it works

```bash
curl -s "$ES/_cat/indices/context*?v"
curl -s "$ES/context/_mapping?pretty" | head -40
```

The mapping should show a `dense_vector` field with the configured dimensions,
similarity and `index_options.type` (equal to your `index_type`), plus a
`content` text field.
