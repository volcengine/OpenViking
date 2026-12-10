# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Fault-local content fingerprints; no successful-path repair metadata."""

from typing import Any

from openviking.service.index_repair_store import RepairBlocked
from openviking.utils.content_hash import content_md5


class _RepairMixin:
    async def index_repair_vector_contract(self: Any, account_id):
        from openviking.service.index_repair_checkpoint import artifact_digest

        if self._vector_config_resolver is None:
            raise RepairBlocked("vector_contract_unavailable")
        settings = await self._vector_config_resolver.resolve(account_id)
        return {
            "embedding_profile": settings.embedding_profile,
            "embedding_contract": artifact_digest(settings.embedding.model_dump(mode="json")),
            "collection_contract": artifact_digest(settings.vectordb.model_dump(mode="json")),
            "dimension": settings.vectordb.dimension,
            "text_source": settings.embedding.text_source,
            "max_input_tokens": settings.embedding.max_input_tokens,
            "dense": bool(settings.embedding.dense or settings.embedding.hybrid),
            "sparse": bool(settings.embedding.sparse or settings.embedding.hybrid),
        }

    async def capture_index_repair_source(self: Any, uri, *, source_md5, ctx, lease_ref=None):
        if source_md5:
            return {
                "source_protocol": "content_fingerprint_v1",
                "source_kind": "file",
                "source_md5": source_md5,
            }
        if lease_ref is None:
            return {"reason": "original_source_lease_unavailable"}
        await self._async_agfs.pathlock_as_borrowed(lease_ref)
        info = await self.stat_raw(uri, ctx=ctx)
        if not info.get("isDir", info.get("is_dir")):
            return {"reason": "original_fingerprint_unavailable"}
        manifest = await self._capture_repair_manifest(uri, ctx, lease_ref)
        await self._async_agfs.pathlock_as_borrowed(lease_ref)
        return {
            "source_protocol": "content_fingerprint_v1",
            "source_kind": "directory",
            "source_manifest": manifest,
        }

    async def _capture_repair_manifest(self: Any, uri, ctx, lease_ref):
        """Capture source membership only at a fault, under the original tree lock."""
        from openviking.storage.internal_names import is_storage_internal_name

        entries = await self.tree(
            uri,
            output="original",
            show_all_hidden=True,
            node_limit=None,
            level_limit=None,
            ctx=ctx,
        )
        manifest = {}
        for entry in entries:
            if entry.get("access") == "denied":
                raise RepairBlocked("source_manifest_incomplete")
            child = entry.get("uri")
            if not child or child.rstrip("/") == uri.rstrip("/"):
                continue
            if not child.startswith(uri.rstrip("/") + "/"):
                raise RepairBlocked("source_manifest_out_of_scope")
            name = child.rsplit("/", 1)[-1]
            if is_storage_internal_name(name):
                continue
            directory = bool(entry.get("isDir", entry.get("is_dir")))
            # Root summaries are outputs; descendant summaries are inputs.
            if child.rsplit("/", 1)[0] == uri.rstrip("/") and name in {
                ".abstract.md",
                ".overview.md",
            }:
                continue
            manifest[child] = {
                "directory": directory,
                "md5": None
                if directory
                else content_md5(await self.read_file_bytes(child, ctx=ctx)),
            }
        return manifest

    async def capture_index_repair_dependencies(self: Any, uri, *, ctx, exclude_uri=None):
        from openviking.service.index_repair_fingerprints import dependency_digest

        backend = self._get_vector_store()
        if backend is None:
            raise RepairBlocked("semantic_dependency_protocol_unavailable")
        inventory = await backend.get_incremental_inventory_under_uri(
            uri,
            ctx=ctx,
            recursive=False,
            include_direct_children=True,
            output_fields=["uri", "account_id", "level", "md5", "abstract"],
        )
        prefix = uri.rstrip("/") + "/"
        dependencies = {}
        for record_id, record in inventory.items():
            child = record.get("uri") or ""
            if child == exclude_uri or not child.startswith(prefix) or "/" in child[len(prefix) :]:
                continue
            if record.get("account_id") != ctx.account_id:
                raise RepairBlocked("semantic_dependency_account_mismatch")
            dependencies[record_id] = dependency_digest(record)
        return dependencies

    async def validate_index_repair_source(self: Any, item, *, ctx, lease_ref):
        from openviking.pyagfs.exceptions import AGFSNotFoundError
        from openviking_cli.exceptions import NotFoundError

        parent = item.snapshot.get("semantic_parent")
        if parent:
            from types import SimpleNamespace

            if not await self.validate_index_repair_source(
                SimpleNamespace(uri=parent["uri"], snapshot=parent["snapshot"]),
                ctx=ctx,
                lease_ref=lease_ref,
            ):
                return False
        if item.snapshot.get("source_protocol") != "content_fingerprint_v1":
            raise RepairBlocked("source_protocol_unverifiable")
        await self._async_agfs.pathlock_as_borrowed(lease_ref)
        try:
            info = await self.stat_raw(item.uri, ctx=ctx)
            directory = bool(info.get("isDir", info.get("is_dir")))
            if directory != (item.snapshot.get("source_kind") == "directory"):
                return False
            manifest = item.snapshot.get("source_manifest")
            if manifest is not None:
                return await self._capture_repair_manifest(item.uri, ctx, lease_ref) == manifest
            if directory:
                return True  # Embedding input is checked by the execution consumer.
            return content_md5(await self.read_file_bytes(item.uri, ctx=ctx)) == item.snapshot.get(
                "source_md5"
            )
        except (FileNotFoundError, NotFoundError, AGFSNotFoundError):
            return False
