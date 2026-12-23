# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Options carried with content as it enters downstream processing."""

from __future__ import annotations

from dataclasses import dataclass, replace
from typing import Any, Iterable, Mapping, Optional

from openviking.core.index_metadata import validate_external_metadata
from openviking.storage.acl import AclUpdate
from openviking.utils.tags import normalize_search_tags

_VALID_METADATA_MODES = frozenset({"replace", "merge", "clear"})


@dataclass(frozen=True)
class IngestOptions:
    """Small, serializable options shared across processing stages.

    This is not limited to resource imports. It may be used by any producer
    that submits content into summarization, semantic indexing, or vector
    writing pipelines. Do not put request identity, locks, telemetry collectors,
    or large source payloads here.
    """

    search_tags: Optional[list[str]] = None
    search_tag_mode: str = "replace"
    acl_update: AclUpdate | None = None
    item_root: dict[str, Any] | None = None
    metadata: Optional[dict[str, Any]] = None
    metadata_mode: str = "replace"

    @staticmethod
    def vector_search_tag_mode(mode: str) -> str:
        """Map request intent to the modes understood by vector backends."""
        return "replace" if mode == "clear" else mode

    @staticmethod
    def vector_metadata_mode(mode: str) -> str:
        """Map request metadata mode to the external merge mode."""
        return "replace" if mode == "clear" else mode

    @classmethod
    def _normalize_metadata(
        cls,
        metadata: Mapping[str, Any] | None,
        *,
        mode: str = "replace",
    ) -> tuple[Optional[dict[str, Any]], str]:
        if mode not in _VALID_METADATA_MODES:
            raise ValueError(f"metadata_mode must be one of {sorted(_VALID_METADATA_MODES)}")
        if mode == "clear":
            return {}, "clear"
        if metadata is None:
            return None, "replace"
        validated = validate_external_metadata(dict(metadata))
        return validated, mode

    @classmethod
    def from_search_tags(
        cls,
        tags: Iterable[str] | None,
        *,
        mode: str = "replace",
        metadata: Mapping[str, Any] | None = None,
        metadata_mode: str = "replace",
    ) -> "IngestOptions":
        norm_meta, norm_meta_mode = cls._normalize_metadata(metadata, mode=metadata_mode)
        if mode == "clear":
            return cls(
                search_tags=[],
                search_tag_mode="clear",
                metadata=norm_meta,
                metadata_mode=norm_meta_mode,
            )
        if tags is None:
            return cls(metadata=norm_meta, metadata_mode=norm_meta_mode)
        normalized_tags = normalize_search_tags(tags, discard_invalid=True)
        if mode == "replace" and not normalized_tags:
            return cls(metadata=norm_meta, metadata_mode=norm_meta_mode)
        return cls(
            search_tags=normalized_tags,
            search_tag_mode=mode,
            metadata=norm_meta,
            metadata_mode=norm_meta_mode,
        )

    @classmethod
    def from_value(cls, value: "IngestOptions | Mapping[str, Any] | None") -> "IngestOptions":
        if value is None:
            return cls()
        if isinstance(value, IngestOptions):
            return replace(
                cls.from_search_tags(
                    value.search_tags,
                    mode=value.search_tag_mode,
                    metadata=value.metadata,
                    metadata_mode=value.metadata_mode,
                ),
                acl_update=value.acl_update,
                item_root=value.item_root,
            )
        return replace(
            cls.from_search_tags(
                value.get("search_tags"),
                mode=str(value.get("search_tag_mode", "replace")),
                metadata=value.get("metadata"),
                metadata_mode=str(value.get("metadata_mode", "replace")),
            ),
            acl_update=(
                AclUpdate.model_validate(value["acl_update"])
                if value.get("acl_update") is not None
                else None
            ),
            item_root=value.get("item_root"),
        )

    def to_dict(self) -> dict[str, Any]:
        return {
            "search_tags": list(self.search_tags) if self.search_tags is not None else None,
            "search_tag_mode": self.search_tag_mode,
            "acl_update": self.acl_update.model_dump(mode="json") if self.acl_update else None,
            **({"item_root": self.item_root} if self.item_root else {}),
            **(
                {
                    "metadata": dict(self.metadata),
                    "metadata_mode": self.metadata_mode,
                }
                if self.metadata is not None
                else {}
            ),
        }
