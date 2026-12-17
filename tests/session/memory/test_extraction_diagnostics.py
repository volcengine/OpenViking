from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, patch

import pytest

import openviking.session.compressor_v3 as compressor_v3
from openviking.server.identity import RequestContext, Role
from openviking.session.memory.dataclass import MemoryField, MemoryTypeSchema
from openviking.session.memory.extract_loop import ExtractLoop
from openviking.session.memory.memory_isolation_handler import MemoryIsolationHandler
from openviking.session.memory.merge_op import FieldType, MergeOp
from openviking.session.memory.page_id_map import PageIdMap
from openviking_cli.session.user_id import UserIdentifier


def _context():
    return RequestContext(user=UserIdentifier.the_default_user(), role=Role.USER)


class _Provider:
    def __init__(self, ctx):
        self._ctx = ctx
        self._extract_context = SimpleNamespace(messages=[], page_id_map=PageIdMap())
        self.read_file_contents = {}

    def get_memory_schemas(self, ctx):
        del ctx
        return [
            MemoryTypeSchema(
                memory_type="preferences",
                description="User preferences.",
                directory="viking://user/{user_space}/memories/preferences",
                filename_template="{topic}.md",
                fields=[
                    MemoryField(
                        name="topic", field_type=FieldType.STRING, merge_op=MergeOp.REPLACE
                    ),
                    MemoryField(
                        name="content", field_type=FieldType.STRING, merge_op=MergeOp.PATCH
                    ),
                ],
            )
        ]

    def get_tools(self):
        return []

    def get_extract_context(self):
        return self._extract_context

    def get_output_language(self):
        return "en"

    def instruction(self):
        return "Extract preferences from the conversation."

    async def prefetch(self):
        return []


class _VLM:
    model = "diagnostic-test"
    max_tokens = 4096

    async def get_completion_async(self, **_kwargs):
        return "sdk.set_preferences(topic='editor', content='Use Neovim.')\nsdk.commit()"


@pytest.mark.asyncio
@pytest.mark.parametrize("case", ["success", "retry", "exception", "empty"])
async def test_extract_loop_tracks_content_free_diagnostics(case):
    ctx = _context()
    provider = _Provider(ctx)
    handler = MemoryIsolationHandler(
        ctx,
        provider.get_extract_context(),
        allowed_memory_types={"preferences"},
    )
    config = SimpleNamespace(
        memory=SimpleNamespace(
            link_enabled=False,
            extraction_output_format="python",
        ),
        vlm=SimpleNamespace(max_tokens=4096),
    )
    loop = ExtractLoop(
        vlm=_VLM(),
        viking_fs=MagicMock(),
        ctx=ctx,
        context_provider=provider,
        isolation_handler=handler,
        max_iterations=1,
    )

    valid = await loop.vlm.get_completion_async()
    if case == "retry":
        loop.vlm.get_completion_async = AsyncMock(side_effect=["invalid", valid])
    elif case == "empty":
        loop.vlm.get_completion_async = AsyncMock(return_value="sdk.commit()")
    with (
        patch("openviking.session.memory.extract_loop.get_openviking_config", return_value=config),
        patch("openviking_cli.utils.config.get_openviking_config", return_value=config),
    ):
        if case == "exception":
            from openviking.session.memory.extract_loop import create_extraction_output_protocol

            protocol = type(create_extraction_output_protocol("python"))
            with patch.object(protocol, "parse", side_effect=ValueError("dummy")):
                await loop.run()
            assert loop.parse_error_kind == "parse_exception"
            return
        operations, _ = await loop.run()

    assert operations is not None
    assert compressor_v3._operation_count(operations) == (0 if case == "empty" else 1)
    assert loop.llm_calls == (2 if case == "retry" else 1)
    assert loop.prompt_chars > 0
    assert loop.response_chars > 0
    assert loop.parse_error_kind is None


def test_extraction_scope_name_maps_memory_type_sets():
    assert compressor_v3._extraction_scope_name(None) == "long_term"
    assert compressor_v3._extraction_scope_name({"preferences"}) == "long_term_user"
    assert compressor_v3._extraction_scope_name({"cases", "trajectories"}) == "long_term_agent"
    assert compressor_v3._extraction_scope_name({"preferences", "cases"}) == "long_term"


def test_operation_types_counts_all_operation_kinds():
    operations = SimpleNamespace(
        upsert_operations=[
            SimpleNamespace(memory_type="preferences"),
            SimpleNamespace(memory_type="entities"),
            SimpleNamespace(memory_type="preferences"),
        ],
        delete_file_contents=[SimpleNamespace(memory_type="events")],
        directory_merges=[SimpleNamespace(memory_type="cases")],
    )

    assert compressor_v3._operation_types(operations) == {
        "cases": 1,
        "entities": 1,
        "events": 1,
        "preferences": 2,
    }
    assert compressor_v3._operation_types(None) == {}


def test_log_extraction_diagnostics_is_content_free():
    orchestrator = SimpleNamespace(
        prompt_chars=123,
        response_chars=45,
        parse_error_kind="parse_error",
        llm_calls=2,
    )
    operations = SimpleNamespace(
        upsert_operations=[
            SimpleNamespace(memory_type="preferences"),
            SimpleNamespace(memory_type="entities"),
        ],
        delete_file_contents=[SimpleNamespace(memory_type="events")],
        directory_merges=[],
    )

    with patch.object(compressor_v3, "logger") as log:
        compressor_v3._log_extraction_diagnostics(
            orchestrator, operations, scope="long_term_user", outcome="completed"
        )

    log.info.assert_called_once()
    args = log.info.call_args.args
    extra = log.info.call_args.kwargs["extra"]
    assert extra == {
        "memory_scope": "long_term_user",
        "outcome": "completed",
        "operation_count": 3,
        "operation_types": {"entities": 1, "events": 1, "preferences": 1},
        "prompt_chars": 123,
        "response_chars": 45,
        "parse_error_kind": "parse_error",
        "llm_calls": 2,
    }
    assert "Use Neovim" not in " ".join(str(arg) for arg in args)
