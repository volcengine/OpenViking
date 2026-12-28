# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Unified VikingDB collection adapter for private and Volcengine deployments."""

from __future__ import annotations

from copy import deepcopy
from typing import Any, Dict, Optional

from openviking.storage.vectordb.collection.collection import Collection
from openviking.storage.vectordb.collection.vikingdb_collection import (
    VikingDBCollection,
    get_or_create_volcengine_collection,
    supports_item_catalog,
)

from .base import (
    VIKINGDB_STRING_FIELD_BYTE_LIMIT,
    VIKINGDB_TEXT_FIELD_BYTE_LIMIT,
    CollectionAdapter,
)


class VikingDBCollectionAdapter(CollectionAdapter):
    """Unified adapter for private VikingDB (``vikingdb``) and Volcengine (``volcengine``)."""

    _STRING_FIELD_BYTE_LIMIT = VIKINGDB_STRING_FIELD_BYTE_LIMIT
    _TEXT_FIELD_BYTE_LIMIT = VIKINGDB_TEXT_FIELD_BYTE_LIMIT
    USE_CONTENT_FIELD = True
    supports_fulltext_grep = True
    enable_path_glob = True
    supports_indexed_tree = True
    supports_item_search = True

    def __init__(
        self,
        *,
        mode: str = "volcengine",
        project_name: str,
        collection_name: str,
        index_name: str,
        host: Optional[str] = None,
        headers: Optional[dict[str, str]] = None,
        ak: Optional[str] = None,
        sk: Optional[str] = None,
        region: Optional[str] = None,
        session_token: Optional[str] = None,
        api_key: Optional[str] = None,
        console_host: Optional[str] = None,
        data_host: Optional[str] = None,
        collection_meta: Optional[Dict[str, Any]] = None,
    ):
        super().__init__(collection_name=collection_name, index_name=index_name)
        self.mode = mode
        self._project_name = project_name
        self._host = host
        self._headers = headers
        self._ak = ak
        self._sk = sk
        self._region = region
        self._session_token = session_token
        self._api_key = api_key
        self._console_host = console_host
        self._data_host = data_host
        self._collection_meta = deepcopy(collection_meta) if collection_meta is not None else {}
        for field, expected in (("ProjectName", project_name), ("CollectionName", collection_name)):
            if self._collection_meta.get(field, expected) != expected:
                raise ValueError(f"Volcengine collection_meta {field} does not match configuration")

    @classmethod
    def from_config(cls, config: Any) -> VikingDBCollectionAdapter:
        common = {
            "project_name": config.project_name or "default",
            "collection_name": config.name or "context",
            "index_name": config.index_name or "default",
        }
        if config.backend == "vikingdb":
            if not config.vikingdb or not config.vikingdb.host:
                raise ValueError("VikingDB backend requires a valid host")
            return cls(
                mode="vikingdb",
                host=config.vikingdb.host,
                headers=config.vikingdb.headers,
                **common,
            )
        cfg = getattr(config, "volcengine", None)
        if not cfg:
            raise ValueError("Volcengine backend requires volcengine configuration")
        if cfg.api_key and not (cfg.host or cfg.region):
            raise ValueError("Volcengine api_key mode requires host or region configuration")
        if not cfg.api_key and not (cfg.ak and cfg.sk and cfg.region):
            raise ValueError(
                "Volcengine backend requires AK, SK, and Region configuration "
                "when api_key is not set"
            )
        return cls(
            mode="volcengine",
            ak=cfg.ak,
            sk=cfg.sk,
            region=cfg.region,
            session_token=cfg.session_token,
            api_key=cfg.api_key,
            host=cfg.host,
            console_host=cfg.console_host,
            data_host=cfg.data_host,
            collection_meta=cfg.collection_meta,
            **common,
        )

    def _meta(self) -> Dict[str, Any]:
        return {
            "ProjectName": self._project_name,
            "CollectionName": self._collection_name,
        }

    def _config(self) -> Dict[str, Any]:
        return {
            "AK": self._ak,
            "SK": self._sk,
            "Region": self._region,
            "SessionToken": self._session_token,
            "ApiKey": self._api_key,
            "Host": self._host,
            "ConsoleHost": self._console_host,
            "DataHost": self._data_host,
        }

    def validate_item_support(self) -> None:
        if self._api_key:
            if "Fields" in self._collection_meta and not supports_item_catalog(
                self._collection_meta
            ):
                raise NotImplementedError("VikingDB collection does not have the Item schema")
            return
        self.get_collection()
        if not supports_item_catalog(self._collection_meta):
            raise NotImplementedError("VikingDB collection does not have the Item schema")

    def _new_collection_handle(self) -> Collection:
        if self.mode == "vikingdb":
            return Collection(
                VikingDBCollection(
                    host=self._host,
                    headers=self._headers,
                    meta_data=self._meta(),
                )
            )
        if self._api_key:
            meta = {
                **deepcopy(self._collection_meta),
                **self._meta(),
                "IndexName": self._index_name,
            }
            return Collection(
                VikingDBCollection.from_api_key(
                    api_key=self._api_key,
                    host=self._host,
                    region=self._region,
                    meta_data=meta,
                )
            )
        if self._ak is None or self._sk is None or self._region is None:
            raise ValueError("AK/SK mode requires ak, sk, and region")
        return Collection(
            VikingDBCollection.from_volcengine(
                ak=self._ak,
                sk=self._sk,
                region=self._region,
                session_token=self._session_token,
                meta_data=self._meta(),
                console_host=self._console_host,
                data_host=self._data_host,
            )
        )

    def _load_existing_collection_if_needed(self) -> None:
        if self._collection is not None:
            return
        candidate = self._new_collection_handle()
        if self._api_key:
            self._collection = candidate
            return
        meta = candidate.get_meta_data() or {}
        if meta and meta.get("CollectionName"):
            self._collection_meta = meta
            self._collection = candidate

    def _create_backend_collection(self, meta: Dict[str, Any]) -> Collection:
        if self.mode == "vikingdb":
            self._load_existing_collection_if_needed()
            if self._collection is None:
                raise NotImplementedError("private vikingdb collection should be pre-created")
            return self._collection
        if self._api_key:
            raise NotImplementedError(
                "volcengine backend with api_key does not support create_collection; "
                "pre-create collection/index/schema out of band"
            )
        payload = {**meta, **self._meta()}
        collection = get_or_create_volcengine_collection(
            config=self._config(),
            meta_data=payload,
        )
        self._collection_meta = dict(payload)
        return collection

    def drop_collection(self) -> bool:
        dropped = super().drop_collection()
        if dropped and not self._api_key:
            self._collection_meta = {}
        return dropped

    def close(self) -> None:
        super().close()
        if not self._api_key:
            self._collection_meta = {}

    def _sanitize_scalar_index_fields(
        self,
        scalar_index_fields: list[str],
        fields_meta: list[dict[str, Any]],
    ) -> list[str]:
        date_time_fields = {
            field.get("FieldName") for field in fields_meta if field.get("FieldType") == "date_time"
        }
        return [field for field in scalar_index_fields if field not in date_time_fields]

    def _build_default_index_meta(
        self,
        *,
        index_name: str,
        distance: str,
        use_sparse: bool,
        sparse_weight: float,
        scalar_index_fields: list[str],
    ) -> Dict[str, Any]:
        index_type = "hnsw_hybrid" if use_sparse else "hnsw"
        index_meta: Dict[str, Any] = {
            "IndexName": index_name,
            "VectorIndex": {
                "IndexType": index_type,
                "Distance": distance,
                "Quant": "int8",
            },
            "ScalarIndex": scalar_index_fields,
        }
        if use_sparse:
            index_meta["VectorIndex"]["EnableSparse"] = True
            index_meta["VectorIndex"]["SearchWithSparseLogitAlpha"] = sparse_weight
        return index_meta
