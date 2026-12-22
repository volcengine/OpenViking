# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""A tiny in-memory Elasticsearch stand-in for adapter unit tests.

It implements only the endpoints and query clauses the OpenViking
Elasticsearch backend emits, so the adapter can be exercised end to end
without a cluster. It is not a reference implementation of Elasticsearch:
scoring, analyzers and aggregations are simplified on purpose.
"""

from __future__ import annotations

import json
import math
import re
from typing import Any

import httpx


def _segments(path: str) -> list[str]:
    return [part for part in path.strip("/").split("/") if part]


# Mirrors Elasticsearch's own acceptance rules for ``index_options.type``, so a
# mapping this backend writes has to be one a real cluster would take.
_INDEX_TYPE_MIN_VERSION = {
    "hnsw": (8, 0),
    "int8_hnsw": (8, 12),
    "flat": (8, 13),
    "bbq_hnsw": (8, 18),
}
_GRAPH_INDEX_TYPES = {"hnsw", "int8_hnsw", "bbq_hnsw"}
_BBQ_MIN_DIMS = 64


class FakeElasticsearch:
    def __init__(self, *, version: str = "9.0.0"):
        self.version = version
        self.indices: dict[str, dict[str, Any]] = {}
        # Bodies of every search request, so tests can assert which query path ran.
        self.searches: list[dict[str, Any]] = []

    # ------------------------------------------------------------------
    # Transport entry point
    # ------------------------------------------------------------------

    def transport(self) -> httpx.MockTransport:
        return httpx.MockTransport(self.handle)

    def handle(self, request: httpx.Request) -> httpx.Response:
        method = request.method
        parts = _segments(request.url.path)
        body = self._body(request)

        if not parts:
            return self._json({"version": {"number": self.version}, "tagline": "fake"})

        if method == "HEAD":
            return httpx.Response(200 if parts[0] in self.indices else 404)

        if parts[0] == "_bulk":
            return self._json(self._bulk(body))

        index = self.indices.get(parts[0])
        if len(parts) == 1:
            if method == "PUT":
                if index is not None:
                    return self._error(400, "resource_already_exists_exception")
                rejection = self._validate_mapping(body.get("mappings") or {})
                if rejection:
                    return self._error(400, rejection)
                self.indices[parts[0]] = {"mapping": body.get("mappings") or {}, "docs": {}}
                return self._json({"acknowledged": True})
            if method == "DELETE":
                if index is None:
                    return self._error(404, "index_not_found_exception")
                del self.indices[parts[0]]
                return self._json({"acknowledged": True})
            if method == "GET":
                return self._json({"mappings": index["mapping"]})

        if index is None:
            return self._error(404, "index_not_found_exception")

        tail = parts[1:]
        if tail == ["_search"] and method == "POST":
            return self._json(self._search(index, body))
        if tail == ["_count"] and method == "POST":
            query = body.get("query") or {"match_all": {}}
            count = sum(1 for doc in index["docs"].values() if _matches(query, doc))
            return self._json({"count": count})
        if tail == ["_mget"] and method == "POST":
            docs = []
            for doc_id in body.get("ids") or []:
                doc = index["docs"].get(doc_id)
                if doc is None:
                    docs.append({"_index": parts[0], "_id": doc_id, "found": False})
                else:
                    docs.append({"_index": parts[0], "_id": doc_id, "found": True, "_source": doc})
            return self._json({"docs": docs})
        if tail == ["_delete_by_query"]:
            query = body.get("query") or {"match_all": {}}
            ids = [doc_id for doc_id, doc in index["docs"].items() if _matches(query, doc)]
            for doc_id in ids:
                index["docs"].pop(doc_id, None)
            return self._json({"deleted": len(ids)})
        if tail == ["_refresh"]:
            return self._json({"_shards": {"successful": 1}})
        if tail == ["_mapping"] and method == "PUT":
            index["mapping"].setdefault("properties", {}).update(body.get("properties") or {})
            return self._json({"acknowledged": True})
        if len(tail) == 2 and tail[0] == "_doc" and method == "GET":
            doc = index["docs"].get(tail[1])
            if doc is None:
                return self._error(404, "document_missing_exception")
            return self._json({"_index": parts[0], "_id": tail[1], "found": True, "_source": doc})
        if len(tail) == 2 and tail[0] == "_doc" and method == "PUT":
            index["docs"][tail[1]] = dict(body)
            return self._json({"_index": parts[0], "_id": tail[1], "result": "created"})
        if len(tail) == 2 and tail[0] == "_doc" and method == "DELETE":
            existed = index["docs"].pop(tail[1], None) is not None
            return self._json({"result": "deleted" if existed else "not_found"})

        return self._error(400, f"fake_elasticsearch_unsupported:{method}:{request.url.path}")

    # ------------------------------------------------------------------
    # Mapping validation
    # ------------------------------------------------------------------

    def _validate_mapping(self, mappings: dict[str, Any]) -> str | None:
        """Return the reason a real cluster would reject this mapping, if any."""
        for name, mapping in (mappings.get("properties") or {}).items():
            if not isinstance(mapping, dict) or mapping.get("type") != "dense_vector":
                continue
            reason = self._validate_dense_vector(mapping)
            if reason:
                return f"mapper_parsing_exception: field [{name}] {reason}"
        return None

    def _validate_dense_vector(self, mapping: dict[str, Any]) -> str | None:
        dims = int(mapping.get("dims") or 0)
        if mapping.get("index", True) is False:
            if "similarity" in mapping:
                return "requires field [index] to be configured in order to use [similarity]"
            if "index_options" in mapping:
                return "requires field [index] to be configured in order to use [index_options]"
            return None
        # An indexed float field defaults to hnsw when index_options is omitted.
        options = mapping.get("index_options") or {"type": "hnsw"}
        index_type = options.get("type")
        minimum = _INDEX_TYPE_MIN_VERSION.get(str(index_type))
        if minimum is None:
            return f"unknown index type [{index_type}]"
        if _version_tuple(self.version) < minimum:
            return f"unknown index type [{index_type}]"
        if index_type not in _GRAPH_INDEX_TYPES:
            for key in ("m", "ef_construction"):
                if key in options:
                    return f"unknown parameter [{key}] in [index_options] for [{index_type}]"
        if str(index_type).startswith("bbq_") and dims < _BBQ_MIN_DIMS:
            return f"[{index_type}] does not support dimensions fewer than {_BBQ_MIN_DIMS}; provided={dims}"
        return None

    # ------------------------------------------------------------------
    # Endpoint implementations
    # ------------------------------------------------------------------

    def _bulk(self, body: str) -> dict[str, Any]:
        lines = [line for line in body.split("\n") if line.strip()]
        items: list[dict[str, Any]] = []
        position = 0
        while position < len(lines):
            action = json.loads(lines[position])
            position += 1
            ((op, meta),) = action.items()
            payload: dict[str, Any] = {}
            if op in {"index", "create", "update"}:
                payload = json.loads(lines[position])
                position += 1
            index = self.indices.get(meta["_index"])
            if index is None:
                items.append({op: {"status": 404, "error": {"type": "index_not_found"}}})
                continue
            doc_id = meta["_id"]
            if op in {"index", "create"}:
                index["docs"][doc_id] = payload
                items.append({op: {"status": 201}})
            elif op == "update":
                doc = index["docs"].get(doc_id)
                if doc is None:
                    items.append({op: {"status": 404, "error": {"type": "document_missing"}}})
                else:
                    doc.update(payload.get("doc") or {})
                    items.append({op: {"status": 200}})
            elif op == "delete":
                existed = index["docs"].pop(doc_id, None) is not None
                items.append({op: {"status": 200 if existed else 404}})
            else:
                items.append({op: {"status": 400, "error": {"type": "bad_action"}}})
        return {"took": 1, "errors": False, "items": items}

    def _search(self, index: dict[str, Any], body: dict[str, Any]) -> dict[str, Any]:
        self.searches.append(json.loads(json.dumps(body)))
        knn = body.get("knn")
        if knn:
            hits = self._knn_hits(index, knn)
        else:
            query = body.get("query") or {"match_all": {}}
            hits = []
            for doc_id, doc in index["docs"].items():
                matched, score = _evaluate(query, doc)
                if matched:
                    hits.append({"_index": "x", "_id": doc_id, "_score": score, "_source": doc})
        sort = body.get("sort")
        if sort:
            field, options = next(iter(sort[0].items()))
            reverse = options.get("order", "desc") == "desc"
            present = [hit for hit in hits if hit["_source"].get(field) is not None]
            missing = [hit for hit in hits if hit["_source"].get(field) is None]
            present.sort(key=lambda hit: hit["_source"][field], reverse=reverse)
            # Elasticsearch's "missing": "_last" keeps absent values last in
            # both directions, as the backend asks.
            hits = present + missing
        else:
            hits.sort(key=lambda hit: hit["_score"], reverse=True)
        aggregations: dict[str, Any] = {}
        for name, agg in (body.get("aggs") or {}).items():
            terms = agg.get("terms") or {}
            field = terms.get("field")
            buckets: dict[str, int] = {}
            for hit in hits:
                for value in [hit["_source"].get(field)]:
                    if value is None:
                        continue
                    for item in value if isinstance(value, list) else [value]:
                        buckets[str(item)] = buckets.get(str(item), 0) + 1
            aggregations[name] = {
                "buckets": [{"key": key, "doc_count": count} for key, count in buckets.items()]
            }
        start = int(body.get("from") or 0)
        size = int(body.get("size") or 10)
        page = hits[start : start + size]
        includes = (body.get("_source") or {}).get("includes")
        if includes:
            for hit in page:
                hit["_source"] = {key: hit["_source"].get(key) for key in includes}
        response: dict[str, Any] = {
            "took": 1,
            "hits": {"total": {"value": len(hits)}, "hits": page},
        }
        if aggregations:
            response["aggregations"] = aggregations
        return response

    # ------------------------------------------------------------------
    # Helpers
    # ------------------------------------------------------------------

    def _knn_hits(self, index: dict[str, Any], knn: dict[str, Any]) -> list[dict[str, Any]]:
        """Approximate kNN with a pre-filter, as Elasticsearch 8.0+ runs it.

        The filter is applied before the candidate list is cut, which is the
        behaviour a post-filter cannot provide.
        """
        field = knn["field"]
        mapping = (index["mapping"].get("properties") or {}).get(field) or {}
        assert mapping.get("index") is not False, "knn search requires an indexed dense_vector"
        vector = knn["query_vector"]
        k = int(knn.get("k") or index.get("size") or 10)
        candidates = int(knn.get("num_candidates") or k)
        assert k <= candidates, f"k={k} exceeds num_candidates={candidates}"
        filter_query = knn.get("filter")
        similarity = mapping.get("similarity") or "cosine"
        hits = []
        for doc_id, doc in index["docs"].items():
            stored = doc.get(field)
            if stored is None or len(stored) != len(vector):
                continue
            if filter_query is not None and not _matches(filter_query, doc):
                continue
            score = _knn_score(similarity, stored, vector)
            hits.append({"_index": "x", "_id": doc_id, "_score": score, "_source": doc})
        hits.sort(key=lambda hit: hit["_score"], reverse=True)
        return hits[:k]

    @staticmethod
    def _body(request: httpx.Request) -> Any:
        if not request.content:
            return {}
        if "ndjson" in (request.headers.get("content-type") or ""):
            return request.content.decode("utf-8")
        return json.loads(request.content)

    @staticmethod
    def _json(payload: Any) -> httpx.Response:
        return httpx.Response(200, json=payload)

    @staticmethod
    def _error(status: int, reason: str) -> httpx.Response:
        return httpx.Response(status, json={"error": {"type": reason, "reason": reason}})


def _version_tuple(version: str) -> tuple[int, int]:
    parts = version.split(".")
    return int(parts[0]), int(parts[1]) if len(parts) > 1 else 0


def _values(doc: dict[str, Any], field: str) -> list[Any]:
    value = doc.get(field)
    if value is None:
        return []
    return value if isinstance(value, list) else [value]


def _matches(query: dict[str, Any], doc: dict[str, Any]) -> bool:
    return _evaluate(query, doc)[0]


def _evaluate(query: dict[str, Any], doc: dict[str, Any]) -> tuple[bool, float]:
    if "match_all" in query:
        return True, 1.0
    if "match_none" in query:
        return False, 0.0
    if "bool" in query:
        return _evaluate_bool(query["bool"], doc)
    if "script_score" in query:
        script = query["script_score"]
        matched, _ = _evaluate(script.get("query") or {"match_all": {}}, doc)
        if not matched:
            return False, 0.0
        return True, _script_score(script, doc)
    if "function_score" in query:
        matched, _ = _evaluate(query["function_score"].get("query") or {"match_all": {}}, doc)
        return matched, 0.5 if matched else 0.0
    if "term" in query:
        ((field, value),) = query["term"].items()
        return any(item == value for item in _values(doc, field)), 1.0
    if "terms" in query:
        ((field, values),) = query["terms"].items()
        return any(item in values for item in _values(doc, field)), 1.0
    if "exists" in query:
        field = query["exists"]["field"]
        return bool(_values(doc, field)), 1.0
    if "prefix" in query:
        ((field, value),) = query["prefix"].items()
        return any(str(item).startswith(value) for item in _values(doc, field)), 1.0
    if "wildcard" in query:
        ((field, spec),) = query["wildcard"].items()
        pattern = spec["value"] if isinstance(spec, dict) else spec
        regex = re.compile("^" + re.escape(pattern).replace(r"\*", ".*").replace(r"\?", ".") + "$")
        return any(regex.match(str(item)) for item in _values(doc, field)), 1.0
    if "range" in query:
        ((field, bounds),) = query["range"].items()
        for item in _values(doc, field):
            if _in_range(item, bounds):
                return True, 1.0
        return False, 0.0
    if "match" in query:
        field = next(iter(query["match"]))
        spec = query["match"][field]
        text = spec.get("query") if isinstance(spec, dict) else spec
        document = " ".join(str(item) for item in _values(doc, field)).lower()
        tokens = [token for token in str(text).lower().split() if token]
        hits = sum(1 for token in tokens if token in document)
        return hits > 0, float(hits)
    raise AssertionError(f"fake Elasticsearch does not implement {sorted(query)}")


def _evaluate_bool(clause: dict[str, Any], doc: dict[str, Any]) -> tuple[bool, float]:
    for sub in clause.get("must") or []:
        matched, _ = _evaluate(sub, doc)
        if not matched:
            return False, 0.0
    for sub in clause.get("filter") or []:
        matched, _ = _evaluate(sub, doc)
        if not matched:
            return False, 0.0
    for sub in clause.get("must_not") or []:
        matched, _ = _evaluate(sub, doc)
        if matched:
            return False, 0.0
    should = clause.get("should") or []
    if should:
        hit_count = 0
        score = 0.0
        for sub in should:
            matched, sub_score = _evaluate(sub, doc)
            if matched:
                hit_count += 1
                score += sub_score
        minimum = int(clause.get("minimum_should_match") or (1 if not clause.get("must") else 0))
        if hit_count < minimum:
            return False, 0.0
        return True, score or 1.0
    return True, 1.0


def _in_range(value: Any, bounds: dict[str, Any]) -> bool:
    if isinstance(value, str):
        # Numeric bounds compare as numbers; ISO-8601 timestamps compare
        # lexicographically, which the real date field does after parsing.
        try:
            value = float(value)
        except ValueError:
            pass
    for bound, limit in bounds.items():
        if bound == "gt" and not value > limit:
            return False
        if bound == "gte" and not value >= limit:
            return False
        if bound == "lt" and not value < limit:
            return False
        if bound == "lte" and not value <= limit:
            return False
    return True


def _script_score(script_score: dict[str, Any], doc: dict[str, Any]) -> float:
    source = script_score["script"]["source"]
    vector = script_score["script"]["params"]["q"]
    stored = doc.get("vector") or []
    if not stored or len(stored) != len(vector):
        return 0.0
    if "cosineSimilarity" in source:
        dot = sum(a * b for a, b in zip(stored, vector, strict=True))
        norm = math.sqrt(sum(a * a for a in stored)) * math.sqrt(sum(b * b for b in vector))
        return dot / norm if norm else 0.0
    if "dotProduct" in source:
        return sum(a * b for a, b in zip(stored, vector, strict=True))
    distance = math.sqrt(sum((a - b) ** 2 for a, b in zip(stored, vector, strict=True)))
    return 1.0 / (1.0 + distance)


def _knn_score(similarity: str, stored: list[float], query: list[float]) -> float:
    """Elasticsearch's score transform for the configured vector similarity."""
    dot = sum(a * b for a, b in zip(stored, query, strict=True))
    if similarity == "dot_product":
        return (1.0 + dot) / 2.0
    if similarity == "cosine":
        norm = math.sqrt(sum(a * a for a in stored)) * math.sqrt(sum(b * b for b in query))
        return (1.0 + dot / norm) / 2.0 if norm else 0.0
    distance = sum((a - b) ** 2 for a, b in zip(stored, query, strict=True))
    return 1.0 / (1.0 + distance)
