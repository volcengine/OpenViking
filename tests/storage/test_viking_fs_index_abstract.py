# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0

from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from openviking.pyagfs.exceptions import AGFSNotFoundError
from openviking.server.identity import RequestContext, Role
from openviking.storage.collection_schemas import CollectionSchemas
from openviking.storage.read_result import ReadResult
from openviking.storage.vector_ids import vector_record_id
from openviking.storage.viking_fs import VikingFS
from openviking_cli.exceptions import (
    InvalidArgumentError,
    NotFoundError,
    NotInitializedError,
    OpenVikingError,
    PermissionDeniedError,
    ResourceExhaustedError,
)
from openviking_cli.session.user_id import UserIdentifier
from openviking_cli.utils.config.vectordb_config import VectorDBBackendConfig

URI = "viking://resources/wiki/chunk.md"


@pytest.fixture
def indexed_file():
    ctx = RequestContext(user=UserIdentifier("acct", "alice"), role=Role.USER)
    vector_store = SimpleNamespace(
        get_strict=AsyncMock(return_value=[{"uri": URI, "level": 2, "abstract": "摘要"}])
    )
    fs = VikingFS(agfs=SimpleNamespace(), vector_store=vector_store)
    fs._async_agfs = SimpleNamespace(
        stat=AsyncMock(return_value={"isDir": False}),
        read=AsyncMock(side_effect=AssertionError("must not read the file body")),
    )
    return fs, vector_store, ctx


async def test_index_abstract_is_an_exact_account_scoped_read(indexed_file):
    fs, vector_store, ctx = indexed_file
    assert await fs.read_file(URI, ctx=ctx, field="abstract") == "摘要"
    vector_store.get_strict.assert_awaited_once_with(
        [vector_record_id("acct", URI, level=2)], ctx=ctx
    )
    fs._async_agfs.read.assert_not_awaited()


async def test_index_abstract_isolated_with_real_vector_backend(
    indexed_file, vector_backend_factory, tmp_path
):
    fs, _, ctx = indexed_file
    backend = vector_backend_factory(
        VectorDBBackendConfig(
            backend="local", name="context", dimension=4, path=str(tmp_path / "vectors")
        )
    )
    fs.vector_store = backend
    other_ctx = RequestContext(user=UserIdentifier("other", "alice"), role=Role.USER)
    try:
        assert await backend.create_collection(
            "context", CollectionSchemas.context_collection("context", 4)
        )
        for owner, abstract in ((ctx, "own abstract"), (other_ctx, "other abstract")):
            await backend._upsert_many_raw(
                [
                    {
                        "id": vector_record_id(owner.account_id, URI, level=2),
                        "uri": URI,
                        "account_id": owner.account_id,
                        "level": 2,
                        "context_type": "resource",
                        "abstract": abstract,
                        "vector": [1.0, 0.0, 0.0, 0.0],
                    }
                ],
                ctx=owner,
            )
        assert await fs.read_file(URI, ctx=ctx, field="abstract") == "own abstract"
        assert await fs.read_file(URI, ctx=other_ctx, field="abstract") == "other abstract"
        await backend.strict_delete([vector_record_id("acct", URI, level=2)], ctx=ctx)
        with pytest.raises(NotFoundError):
            await fs.read_file(URI, ctx=ctx, field="abstract")
        assert await fs.read_file(URI, ctx=other_ctx, field="abstract") == "other abstract"
    finally:
        await backend.close()


@pytest.mark.parametrize("abstract", ["", None])
@pytest.mark.parametrize("with_meta", [False, True])
async def test_empty_index_abstract_is_not_a_missing_record(indexed_file, abstract, with_meta):
    fs, vector_store, ctx = indexed_file
    vector_store.get_strict.return_value[0]["abstract"] = abstract
    result = await fs.read_file(URI, ctx=ctx, field="abstract", with_meta=with_meta)
    assert (result.content if with_meta else result) == ""


@pytest.mark.parametrize(
    "records",
    [[], [{"uri": URI, "level": 0}], [{"uri": URI + "/other.md", "level": 2}]],
)
async def test_missing_l2_record_reports_index_state(indexed_file, records):
    fs, vector_store, ctx = indexed_file
    vector_store.get_strict.return_value = records
    with pytest.raises(NotFoundError) as exc:
        await fs.read_file(URI, ctx=ctx, field="abstract")
    assert "not have been indexed yet" in exc.value.details["reason"]


@pytest.mark.parametrize("with_meta", [False, True])
async def test_stored_abstract_remains_readable_without_file_body(indexed_file, with_meta):
    fs, _, ctx = indexed_file
    fs._async_agfs.stat.side_effect = AGFSNotFoundError("file was deleted")
    result = await fs.read_file(URI, ctx=ctx, field="abstract", with_meta=with_meta)
    assert result == (ReadResult("摘要", {"timestamp_version": None}) if with_meta else "摘要")


async def test_index_storage_failure_is_not_a_missing_record(indexed_file):
    fs, vector_store, ctx = indexed_file
    error = RuntimeError("vector storage unavailable")
    vector_store.get_strict.side_effect = error
    with pytest.raises(RuntimeError) as exc:
        await fs.read_file(URI, ctx=ctx, field="abstract")
    assert exc.value is error


async def test_unconfigured_index_storage_is_an_error(indexed_file):
    fs, _, ctx = indexed_file
    fs.vector_store = None
    with pytest.raises(NotInitializedError):
        await fs.read_file(URI, ctx=ctx, field="abstract")


@pytest.mark.parametrize("filename", [".abstract.md", ".overview.md"])
async def test_summary_sidecars_are_not_l2_inputs(indexed_file, filename):
    fs, vector_store, ctx = indexed_file
    with pytest.raises(InvalidArgumentError):
        await fs.read_file(f"viking://resources/wiki/{filename}", ctx=ctx, field="abstract")
    vector_store.get_strict.assert_not_awaited()


async def test_directory_does_not_fall_back_or_aggregate(indexed_file):
    fs, vector_store, ctx = indexed_file
    fs._async_agfs.stat.return_value = {"isDir": True}
    with pytest.raises(InvalidArgumentError):
        await fs.read_file("viking://resources/wiki", ctx=ctx, field="abstract")
    vector_store.get_strict.assert_not_awaited()


async def test_index_abstract_metadata_uses_one_fresh_file_stat(indexed_file):
    fs, vector_store, ctx = indexed_file
    fs._async_agfs.stat.return_value = {"isDir": False, "timestamp_version": 1700000000123}
    result = await fs.read_file(URI, ctx=ctx, field="abstract", with_meta=True)
    assert result == ReadResult("摘要", {"timestamp_version": 1700000000123})
    fs._async_agfs.stat.assert_awaited_once()
    assert fs._async_agfs.stat.await_args.kwargs["refresh"] is True
    vector_store.get_strict.assert_awaited_once()
    fs._async_agfs.read.assert_not_awaited()


@pytest.mark.parametrize("acl_checked", [False, True])
async def test_private_peer_uri_is_denied_before_index_read(indexed_file, acl_checked):
    fs, vector_store, ctx = indexed_file
    with pytest.raises(PermissionDeniedError):
        await fs.read_file(
            "viking://user/bob/memories/private.md",
            ctx=ctx,
            field="abstract",
            acl_checked=acl_checked,
        )
    vector_store.get_strict.assert_not_awaited()


async def test_index_abstract_respects_byte_limit_and_rejects_invalid_storage(indexed_file):
    fs, vector_store, ctx = indexed_file
    with pytest.raises(ResourceExhaustedError):
        await fs.read_file(URI, ctx=ctx, field="abstract", max_bytes=5)
    vector_store.get_strict.return_value[0]["abstract"] = {"invalid": "record"}
    with pytest.raises(OpenVikingError) as exc:
        await fs.read_file(URI, ctx=ctx, field="abstract")
    assert exc.value.code == "INTERNAL"
