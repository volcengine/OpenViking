# Elasticsearch as the vector backend (7.17+)

OpenViking can keep its context collection in Elasticsearch. This guide covers
what the backend does, what it deliberately does not do, and how to configure
it for a 7.17 cluster.

## Requirements

- Elasticsearch **7.17 or newer** (8.x is accepted; the backend only uses APIs
  that are stable across both lines). OpenSearch is not tested.
- Dense embeddings that fit `dense_vector`: at most **4096** dimensions.
- No sparse embeddings: `sparse_weight` must be `0`.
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
        "index_type": "hnsw",
        "m": 16,
        "ef_construction": 100,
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
| `index_type` | `hnsw` | `hnsw` builds the graph index; `flat` scores every candidate exactly |
| `m`, `ef_construction` | `16`, `100` | HNSW build parameters |
| `number_of_shards` / `number_of_replicas` | `1` / `0` | Index settings |
| `refresh` | `wait_for` | `wait_for` makes writes visible before they return; `false` is faster for bulk import but reads lag by `index.refresh_interval` |
| `max_result_window` | `10000` | Must match the index setting; deeper pagination fails instead of truncating |

Collections are Elasticsearch indices, so the collection name must be a valid
index name: lowercase, no `/ \ * ? " < > | , # :` and no leading `_`, `-` or
`+`. Metadata (schema, description, index parameters) lives in the companion
`<collection>__ov_meta` index; do not delete it while the collection is in use.

## What you get

- Dense similarity search with `cosine`, `l2` and `ip`, using Elasticsearch's
  `dense_vector` and `script_score` predefined similarity functions.
- The usual OpenViking filters: account/ACL predicates, path scope with relative
  depth, tag lists, ranges on timestamps, `must_not`, `contains` on keyword
  fields.
- Scalar ordering, counts, grouped counts, fetch, partial update and delete.
- BM25 keyword search over the stored `content` field, which also feeds the
  `search_type: keywords` retrieval mode.

## Trade-offs

**Filters are applied after the graph search.** Elasticsearch 7.x has no
filter-aware `knn` search (that arrived in 8.0), so the HNSW walk produces a
candidate set and the filter prunes it. A very narrow filter (one account, a
small path scope) can return fewer than `limit` hits even when more matches
exist. For such scopes, set `"index_type": "flat"`: vectors are then scored
exhaustively and the filter applies to every document, at the cost of a full
scan.

**No sparse vectors.** `dense_vector` is the only vector type before 8.11, so
`sparse_weight > 0` is rejected at configuration time. Hybrid dense+sparse
retrieval needs another backend.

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

## Migration notes

The backend is selected per deployment through `storage.vectordb.backend`.
Existing vectors are not copied automatically: export them from the old backend
(see the `ovpack` export with `--include-vectors`) and import them into the new
collection, or re-embed the source context.

## Verifying it works

```bash
curl -s "$ES/_cat/indices/context*?v"
curl -s "$ES/context/_mapping?pretty" | head -40
```

The mapping should show a `dense_vector` field with the configured dimensions
and similarity, plus a `content` text field.
