# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Contract tests for cross-request prompt-schema artifact caching."""

import json
import statistics
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from types import SimpleNamespace
from unittest.mock import patch

import pytest
from pydantic import Field, create_model

from openviking.session.memory import extract_loop as extract_loop_module
from openviking.session.memory.dataclass import MemoryField, MemoryTypeSchema
from openviking.session.memory.extract_loop import ExtractLoop
from openviking.session.memory.memory_type_registry import MemoryTypeRegistry
from openviking.session.memory.merge_op import FieldType, MergeOp
from openviking.session.memory.page_id_map import PageIdMap
from openviking.system_assets import builtin_memory_templates_dir


class _StopAfterPromptSchema(Exception):
    """Stop after prompt-schema construction, before any LLM call."""


class _PromptSchemaProvider:
    read_file_contents = {}
    is_consolidation = False

    def __init__(self, schema, language="zh-CN"):
        self.schema = schema
        self.language = language

    def get_memory_schemas(self, ctx):
        del ctx
        return [self.schema]

    def get_output_language(self):
        return self.language

    def get_tools(self):
        return []

    def get_extract_context(self):
        return SimpleNamespace(page_id_map=PageIdMap())

    def instruction(self):
        return "Extract memory operations."

    async def prefetch(self):
        raise _StopAfterPromptSchema


class _SchemaListProvider(_PromptSchemaProvider):
    """Provider that serves a full schema set through the real ExtractLoop flow."""

    def __init__(self, schemas, language="zh-CN"):
        super().__init__(schemas[0], language)
        self.schemas = list(schemas)

    def get_memory_schemas(self, ctx):
        del ctx
        return list(self.schemas)


class _ExtendingPromptSchemaProvider(_PromptSchemaProvider):
    def __init__(self, schema, language="zh-CN"):
        super().__init__(schema, language)
        self.extension_calls = 0

    def extend_operations_model(self, operations_model, schemas):
        del schemas
        self.extension_calls += 1
        return create_model(
            operations_model.__name__,
            __base__=operations_model,
            directory_merges=(list[str], Field(default_factory=list)),
        )

    @property
    def directory_operations(self):
        return ("merge",)


def _schema():
    return MemoryTypeSchema(
        memory_type="cache_probe",
        description="Cache probe type in {{ language }}.",
        fields=[
            MemoryField(
                name="content",
                field_type=FieldType.STRING,
                description="Free text in {{ language }}.",
                merge_op=MergeOp.PATCH,
            )
        ],
        filename_template="cache_probe.md",
        directory="test://dir",
        peer_enabled=True,
    )


def _builtin_user_schemas():
    registry = MemoryTypeRegistry(load_schemas=False)
    registry.load_from_directory(str(builtin_memory_templates_dir()))
    return [schema for schema in registry.list_all() if getattr(schema, "stage", "user") == "user"]


def _config(*, link_enabled=False, output_format="python"):
    return SimpleNamespace(
        memory=SimpleNamespace(
            link_enabled=link_enabled,
            extraction_output_format=output_format,
        ),
        vlm=SimpleNamespace(max_tokens=None),
    )


def _scope(*, user_ids=("user_a",), peer_ids=()):
    return SimpleNamespace(user_ids=list(user_ids), peer_ids=list(peer_ids))


def _artifacts(
    *,
    schemas,
    output_language="zh-CN",
    output_format="python",
    link_enabled=False,
    consolidation=False,
    role_scope=None,
):
    config = _config(link_enabled=link_enabled, output_format=output_format)
    with patch(
        "openviking_cli.utils.config.get_openviking_config",
        return_value=config,
    ):
        return extract_loop_module._get_or_build_prompt_schema_artifacts(
            schemas=schemas,
            output_language=output_language,
            output_format=output_format,
            link_enabled=link_enabled,
            consolidation=consolidation,
            role_scope=role_scope if role_scope is not None else _scope(),
        )


async def _stop_after_schema(loop, config):
    with (
        pytest.MonkeyPatch.context() as monkeypatch,
    ):
        monkeypatch.setattr(
            "openviking.session.memory.extract_loop.get_openviking_config",
            lambda: config,
        )
        monkeypatch.setattr(
            "openviking_cli.utils.config.get_openviking_config",
            lambda: config,
        )
        with pytest.raises(_StopAfterPromptSchema):
            await loop.run()


@pytest.fixture(autouse=True)
def _clear_prompt_schema_cache():
    extract_loop_module._PROMPT_SCHEMA_CACHE.clear()
    yield
    extract_loop_module._PROMPT_SCHEMA_CACHE.clear()


class TestPromptSchemaCache:
    def test_unrelated_request_dimensions_share_cached_artifacts(self):
        schema = _schema()
        first = _artifacts(schemas=[schema])
        same = _artifacts(
            schemas=[schema.model_copy(deep=True)],
            role_scope=_scope(user_ids=("user_a",), peer_ids=()),
        )

        assert same[0] is first[0]
        assert same[1] is first[1]
        assert same[2] is not first[2]

        other_user = _artifacts(
            schemas=[schema],
            role_scope=_scope(user_ids=("user_b",), peer_ids=()),
        )
        json_output = _artifacts(schemas=[schema], output_format="json")

        assert other_user[0] is first[0]
        assert other_user[1] is first[1]
        assert json_output[0] is first[0]
        assert json_output[1] is first[1]
        assert json_output[2] is not first[2]

        same_order = _artifacts(
            schemas=[schema],
            role_scope=_scope(user_ids=("user_b", "user_a"), peer_ids=("peer_b", "peer_a")),
        )
        reversed_order = _artifacts(
            schemas=[schema],
            role_scope=_scope(user_ids=("user_a", "user_b"), peer_ids=("peer_a", "peer_b")),
        )
        assert reversed_order[0] is same_order[0]

        variants = [
            _artifacts(schemas=[schema.model_copy(update={"description": "Changed."})]),
            _artifacts(schemas=[schema], output_language="en"),
            _artifacts(schemas=[schema], link_enabled=True),
            _artifacts(schemas=[schema], consolidation=True),
            _artifacts(schemas=[schema], role_scope=_scope(peer_ids=("peer_a",))),
        ]
        for variant in variants:
            assert variant[0] is not first[0]

    def test_peer_scope_does_not_alias_a_type_with_peer_suffix(self):
        schema = _schema()
        suffixed = schema.model_copy(update={"memory_type": "cache_probe_peer"})
        scope = _scope(peer_ids=("peer_a",))
        generator, operations, _ = _artifacts(schemas=[schema, suffixed], role_scope=scope)

        data = operations.model_validate(
            {"cache_probe": [{"page_id": 100, "peer_id": "peer_a", "content": "note"}]}
        )
        assert data.cache_probe[0].peer_id == "peer_a"
        assert "peer_id" not in generator.create_flat_data_model(suffixed).model_fields

    def test_ten_user_round_robin_keeps_cache_hot(self):
        schema = _schema()
        first = _artifacts(schemas=[schema], role_scope=_scope(user_ids=("user-0",)))

        for index in range(10):
            artifacts = _artifacts(
                schemas=[schema],
                output_format="json" if index % 2 else "python",
                role_scope=_scope(user_ids=(f"user-{index}",)),
            )
            assert artifacts[0] is first[0]
            assert artifacts[1] is first[1]

        assert len(extract_loop_module._PROMPT_SCHEMA_CACHE) == 1

    @pytest.mark.parametrize(
        ("link_enabled", "output_format"),
        [(False, "python"), (True, "python"), (False, "json"), (True, "json")],
    )
    @pytest.mark.asyncio
    async def test_hot_cache_preserves_compiled_contract(self, link_enabled, output_format):
        schema = _schema()
        config = _config(link_enabled=link_enabled, output_format=output_format)
        loops = []

        for _ in range(2):
            provider = _PromptSchemaProvider(schema)
            loop = ExtractLoop(
                vlm=SimpleNamespace(model="test-model", max_tokens=None),
                viking_fs=object(),
                ctx=object(),
                context_provider=provider,
                isolation_handler=SimpleNamespace(get_read_scope=_scope),
            )
            await _stop_after_schema(loop, config)
            loops.append(loop)

        first, second = loops
        assert second.schema_model_generator is first.schema_model_generator
        assert second._operations_model is first._operations_model
        assert second._output_protocol is not first._output_protocol
        assert json.dumps(
            second._operations_model.model_json_schema(), sort_keys=True
        ) == json.dumps(first._operations_model.model_json_schema(), sort_keys=True)
        assert second._output_protocol.render_contract(
            second._output_context
        ) == first._output_protocol.render_contract(first._output_context)

    @pytest.mark.asyncio
    async def test_provider_extensions_and_output_context_are_request_scoped(self):
        schema = _schema()
        config = _config()
        loops = []

        for _ in range(2):
            provider = _ExtendingPromptSchemaProvider(schema)
            loop = ExtractLoop(
                vlm=SimpleNamespace(model="test-model", max_tokens=None),
                viking_fs=object(),
                ctx=object(),
                context_provider=provider,
                isolation_handler=SimpleNamespace(get_read_scope=_scope),
            )
            await _stop_after_schema(loop, config)
            loops.append((loop, provider))

        first, first_provider = loops[0]
        second, second_provider = loops[1]
        role_scope = _scope()
        base_model = first.schema_model_generator.create_structured_operations_model(role_scope)

        assert first.schema_model_generator is second.schema_model_generator
        assert base_model is first.schema_model_generator._operations_model
        assert "directory_merges" not in base_model.model_fields
        assert "directory_merges" in first._operations_model.model_fields
        assert "directory_merges" in second._operations_model.model_fields
        assert first._operations_model is not second._operations_model
        assert first._output_context is not second._output_context
        assert first_provider.extension_calls == 1
        assert second_provider.extension_calls == 1
        assert first._output_context.directory_operations == ("merge",)
        assert second._output_context.directory_operations == ("merge",)

    def test_lru_evicts_the_least_recently_used_entry(self, monkeypatch):
        monkeypatch.setattr(extract_loop_module, "_PROMPT_SCHEMA_CACHE_MAX", 3)
        schema = _schema()

        first = _artifacts(schemas=[schema], output_language="lang-0")
        _artifacts(schemas=[schema], output_language="lang-1")
        _artifacts(schemas=[schema], output_language="lang-2")
        _artifacts(schemas=[schema], output_language="lang-0")
        _artifacts(schemas=[schema], output_language="lang-3")

        assert len(extract_loop_module._PROMPT_SCHEMA_CACHE) == 3
        evicted = _artifacts(schemas=[schema], output_language="lang-1")
        assert evicted[0] is not first[0]
        assert _artifacts(schemas=[schema], output_language="lang-0")[0] is first[0]

    def test_concurrent_misses_build_one_cache_entry(self, monkeypatch):
        schema = _schema()
        barrier = threading.Barrier(8)
        original = extract_loop_module.SchemaModelGenerator.generate_all_models
        call_count = 0
        call_count_lock = threading.Lock()

        def slow_generate(self, *args, **kwargs):
            nonlocal call_count
            with call_count_lock:
                call_count += 1
            time.sleep(0.03)
            return original(self, *args, **kwargs)

        monkeypatch.setattr(
            extract_loop_module.SchemaModelGenerator,
            "generate_all_models",
            slow_generate,
        )

        def worker():
            barrier.wait()
            return _artifacts(schemas=[schema])

        with ThreadPoolExecutor(max_workers=8) as executor:
            artifacts = list(executor.map(lambda _: worker(), range(8)))

        assert len({id(item[0]) for item in artifacts}) == 1
        assert len({id(item[1]) for item in artifacts}) == 1
        assert call_count == 2  # explicit build + create_structured_operations_model()

    @pytest.mark.asyncio
    async def test_end_to_end_extract_loop_cache_reduces_pre_llm_elapsed_time(self, monkeypatch):
        """Real ExtractLoop.run() + builtin user schemas: cold vs warm cache."""
        schemas = _builtin_user_schemas()
        assert len(schemas) == 5
        config = _config(link_enabled=False, output_format="python")
        monkeypatch.setattr(extract_loop_module, "get_openviking_config", lambda: config)
        monkeypatch.setattr("openviking_cli.utils.config.get_openviking_config", lambda: config)
        runs = 10

        def new_loop():
            return ExtractLoop(
                vlm=SimpleNamespace(model="test-model", max_tokens=None),
                viking_fs=object(),
                ctx=object(),
                context_provider=_SchemaListProvider(schemas),
                isolation_handler=SimpleNamespace(get_read_scope=_scope),
            )

        async def run_until_prefetch(loop):
            with pytest.raises(_StopAfterPromptSchema):
                await loop.run()

        # Warm interpreter/Pydantic imports once so cold runs measure schema compilation.
        extract_loop_module._PROMPT_SCHEMA_CACHE.clear()
        await run_until_prefetch(new_loop())

        cold_loops = []
        cold_times = []
        for _ in range(runs):
            extract_loop_module._PROMPT_SCHEMA_CACHE.clear()
            loop = new_loop()
            start = time.perf_counter()
            await run_until_prefetch(loop)
            cold_times.append(time.perf_counter() - start)
            cold_loops.append(loop)

        # The last cold run leaves the cache populated for the same schema set.
        warm_loops = []
        warm_times = []
        for _ in range(runs):
            loop = new_loop()
            start = time.perf_counter()
            await run_until_prefetch(loop)
            warm_times.append(time.perf_counter() - start)
            warm_loops.append(loop)

        cold_total = sum(cold_times)
        warm_total = sum(warm_times)
        cold_median = statistics.median(cold_times)
        warm_median = statistics.median(warm_times)
        saved = cold_total - warm_total
        reduction = saved / cold_total if cold_total else 0.0
        speedup = cold_total / warm_total if warm_total else float("inf")
        print(
            "\n[perf] prompt_schema_cache end-to-end ExtractLoop.run() "
            f"(schemas={len(schemas)}, runs={runs}): "
            f"cold={cold_total * 1000:.1f} ms "
            f"(median {cold_median * 1000:.1f} ms/run), "
            f"warm={warm_total * 1000:.1f} ms "
            f"(median {warm_median * 1000:.1f} ms/run), "
            f"saved={saved * 1000:.1f} ms ({reduction:.1%}), "
            f"speedup={speedup:.2f}x"
        )

        assert len({id(loop.schema_model_generator) for loop in cold_loops}) == runs
        assert len({id(loop.schema_model_generator) for loop in warm_loops}) == 1
        assert len({id(loop._output_protocol) for loop in warm_loops}) == runs
        assert len(extract_loop_module._PROMPT_SCHEMA_CACHE) == 1
        assert warm_median < cold_median * 0.75
