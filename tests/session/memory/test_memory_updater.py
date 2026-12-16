# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""
Tests for MemoryUpdater.
"""

import errno
from copy import deepcopy
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, patch

import pytest

from openviking.message import Message
from openviking.message.part import ImagePart, TextPart, ToolPart
from openviking.pyagfs.exceptions import AGFSIoError
from openviking.server.identity import RequestContext, Role
from openviking.session.memory.dataclass import (
    DirectoryOperation,
    MemoryField,
    MemoryFile,
    MemoryOperationSkip,
    MemoryOperationSkipCode,
    MemoryOperationSource,
    MemoryTypeSchema,
    ResolvedOperation,
    ResolvedOperations,
    StoredLink,
)
from openviking.session.memory.memory_type_registry import MemoryTypeRegistry
from openviking.session.memory.memory_updater import (
    ChunkMeta,
    ExtractContext,
    MemoryReadError,
    MemoryUpdater,
    MemoryUpdateResult,
)
from openviking.session.memory.merge_op import (
    FieldType,
    MergeOp,
    SearchReplaceBlock,
    StrPatch,
)
from openviking.session.memory.streaming_memory_updater import (
    MemoryUpdateRequest,
    split_request_by_merge_group,
)
from openviking.session.memory.utils import (
    MemoryFileUtils,
    parse_memory_file_with_fields,
)
from openviking.storage.abstract_overview import parse_abstract_overview
from openviking.storage.queuefs.semantic_executor import SemanticTreeExecutor
from openviking.storage.queuefs.semantic_processor import SemanticProcessor
from openviking.system_assets import builtin_memory_templates_dir
from openviking_cli.exceptions import ConflictError, NotFoundError
from openviking_cli.session.user_id import UserIdentifier
from openviking_cli.utils.config.parser_config import SemanticConfig
from tests.storage.test_abstract_overview_freshness import _FakeFS


class TestMemoryUpdateResult:
    """Tests for MemoryUpdateResult."""

    def test_summary(self):
        """Test summary generation."""
        result = MemoryUpdateResult()
        result.add_written("uri1")
        result.add_edited("uri2")
        result.add_deleted("uri3")

        summary = result.summary()
        assert "Written: 1" in summary
        assert "Edited: 1" in summary
        assert "Deleted: 1" in summary
        assert "Errors: 0" in summary


class TestMemoryUpdater:
    """Tests for MemoryUpdater."""

    @pytest.mark.parametrize(
        ("user_peer", "assistant_peer", "expected"),
        [
            (None, None, "**user**: OWNER_REQUEST\n**assistant**: AGENT_RESPONSE"),
            (
                "workspace-agent",
                "workspace-agent",
                "**user [peer=workspace-agent]**: OWNER_REQUEST\n"
                "**assistant [peer=workspace-agent]**: AGENT_RESPONSE",
            ),
            (
                "owner",
                "agent",
                "**user [peer=owner]**: OWNER_REQUEST\n**assistant [peer=agent]**: AGENT_RESPONSE",
            ),
        ],
    )
    def test_event_chatlog_preserves_role_and_peer(self, user_peer, assistant_peer, expected):
        """通过事件模板验证持久化正文保留角色和 peer。"""
        context = ExtractContext(
            [
                Message(id="u", role="user", peer_id=user_peer, parts=[TextPart("OWNER_REQUEST")]),
                Message(
                    id="a",
                    role="assistant",
                    peer_id=assistant_peer,
                    parts=[TextPart("AGENT_RESPONSE")],
                ),
            ]
        )
        registry = MemoryTypeRegistry(load_schemas=False)
        registry.load_from_yaml(str(builtin_memory_templates_dir() / "events.yaml"))
        schema = registry.get("events")
        assert schema is not None
        rendered = MemoryFileUtils.write(
            MemoryFile(extra_fields={"ranges": "0-1", "summary": "对话记录"}),
            content_template=schema.content_template,
            extract_context=context,
        )
        assert expected in rendered

    @pytest.mark.parametrize(
        ("second_role", "second_peer", "expected"),
        [
            ("user", "workspace-agent", "**user [peer=workspace-agent]**: first second"),
            (
                "assistant",
                "workspace-agent",
                "**user [peer=workspace-agent]**: first...\n"
                "**assistant [peer=workspace-agent]**: ...second",
            ),
            (
                "user",
                "other-agent",
                "**user [peer=workspace-agent]**: first...\n**user [peer=other-agent]**: ...second",
            ),
        ],
    )
    def test_event_chatlog_merges_chunks_only_for_same_role_and_peer(
        self, second_role, second_peer, expected
    ):
        """即使分块来源相同，也不能跨角色或 peer 合并正文。"""
        messages = [
            Message(id="c0", role="user", peer_id="workspace-agent", parts=[TextPart("first ")]),
            Message(id="c1", role=second_role, peer_id=second_peer, parts=[TextPart("second")]),
        ]
        context = ExtractContext(
            messages,
            chunk_meta={
                id(message): ChunkMeta(source_message_id="source", chunk_index=i, chunk_count=2)
                for i, message in enumerate(messages)
            },
        )
        assert context.get_event_content("0-1", "") == expected

    def test_extract_context_initializes_page_id_map(self):
        extract_context = ExtractContext(
            messages=[Message(id="1", role="user", parts=[TextPart(text="hi")])]
        )

        assert extract_context.page_id_map is not None
        page_id = extract_context.page_id_map.get_page_id("viking://user/a/memories/profile.md")
        assert page_id == 1

    def test_extract_context_can_disable_long_text_message_split(self):
        text = "第一句很长很长很长很长很长很长很长很长很长很长很长。" * 8
        messages = [Message(id="1", role="user", parts=[TextPart(text=text)])]

        split_context = ExtractContext(messages)
        unsplit_context = ExtractContext(messages, split_long_text_messages=False)

        assert len(split_context.messages) > 1
        assert len(unsplit_context.messages) == 1
        assert unsplit_context.messages[0] is messages[0]
        assert unsplit_context.chunk_meta == {}

    def test_extract_context_splits_text_around_images_in_source_order(self):
        image_before = ImagePart(url="https://example.invalid/before.png")
        image_between = ImagePart(url="https://example.invalid/between.png", detail="high")
        image_after = ImagePart(url="https://example.invalid/after.png")
        first, second, third, fourth = (f"{letter * 110}\n" for letter in "abcd")
        message = Message(
            id="mixed",
            role="assistant",
            peer_id="browser",
            created_at="2026-01-02T03:04:05Z",
            parts=[
                image_before,
                TextPart(first + second),
                image_between,
                TextPart(third + fourth),
                image_after,
            ],
        )
        original_parts = list(message.parts)

        context = ExtractContext([message])

        assert [chunk.parts for chunk in context.messages] == [
            [image_before, TextPart(first)],
            [TextPart(second), image_between, TextPart(third)],
            [TextPart(fourth), image_after],
        ]
        assert message.parts == original_parts
        assert all(
            (chunk.role, chunk.peer_id, chunk.created_at)
            == (message.role, message.peer_id, message.created_at)
            for chunk in context.messages
        )
        assert [context.chunk_meta[id(chunk)] for chunk in context.messages] == [
            ChunkMeta(source_message_id="mixed", chunk_index=i, chunk_count=3) for i in range(3)
        ]
        assert context.read_message_ranges("1").elements == [context.messages[1:2]]
        assert context.get_event_content("0-2", "summary", 0) == (
            f"**assistant [peer=browser]**: {first}{second}{third}{fourth}"
        )

    @pytest.mark.parametrize(
        "parts",
        [
            pytest.param([ImagePart(url="https://example.invalid/only.png")], id="image-only"),
            pytest.param(
                [TextPart("short"), ImagePart(url="https://example.invalid/short.png")],
                id="short-mixed",
            ),
            pytest.param(
                [
                    TextPart("a" * 110 + "\n" + "b" * 110),
                    ImagePart(url="https://example.invalid/tool.png"),
                    ToolPart(tool_name="read"),
                ],
                id="mixed-with-tool",
            ),
        ],
    )
    def test_extract_context_keeps_unsplittable_mixed_messages(self, parts):
        message = Message(id="mixed", role="user", parts=parts)

        context = ExtractContext([message])

        assert context.messages == [message]
        assert context.messages[0] is message
        assert context.chunk_meta == {}

    def test_extract_context_resource_event_content_hides_add_resource_fields(self):
        resource_uri = "viking://resources/images/2026/06/12/yueqian_jpeg"
        extract_context = ExtractContext(
            messages=[
                Message(
                    id="1",
                    role="user",
                    parts=[
                        TextPart(
                            text=(
                                "## Resource Addition\n"
                                f"Resource URI: {resource_uri}\n"
                                "Source name: yueqian.jpeg\n"
                                "Added at: 2026-06-12T03:43:36.343325+00:00\n"
                                "Resource abstract: This directory contains an anime illustration.\n"
                                "User reason: 这是越前龙马的照片"
                            )
                        )
                    ],
                    created_at="2026-06-12T03:43:36.343325+00:00",
                )
            ]
        )

        content = extract_context.get_resource_event_content(
            "0",
            f"2026-06-12，用户保存了粉丝创作的越前龙马动漫插画资源，资源URI为{resource_uri}。",
        )

        assert (
            content == f"2026-06-12，[用户保存了粉丝创作的越前龙马动漫插画资源]({resource_uri})。"
        )
        assert "Resource URI" not in content
        assert "Added at" not in content
        assert "Resource abstract" not in content
        assert "User reason" not in content

        registry = MemoryTypeRegistry(load_schemas=False)
        registry.load_from_yaml(str(builtin_memory_templates_dir() / "events.yaml"))
        rendered = MemoryFileUtils.write(
            MemoryFile(
                extra_fields={
                    "event_name": "resource_saved",
                    "goal": "save resource",
                    "summary": (
                        "2026-06-12，用户保存了粉丝创作的越前龙马动漫插画资源，"
                        f"资源URI为{resource_uri}。"
                    ),
                    "ranges": "0",
                }
            ),
            content_template=registry.get("events").content_template,
            extract_context=extract_context,
        )

        assert rendered.startswith(content)

    def test_extract_context_event_content_falls_back_to_range_when_summary_empty(self):
        extract_context = ExtractContext(
            messages=[
                Message(
                    id="1",
                    role="user",
                    parts=[TextPart(text="Gina can expand her clothing store now.")],
                    created_at="2023-02-01T00:48:00",
                )
            ]
        )

        content = extract_context.get_event_content("0", "")

        assert "Gina can expand her clothing store now." in content

    @pytest.mark.parametrize("peer_id", [None, "project-peer"])
    def test_extract_context_event_content_skips_tool_only_messages(self, peer_id):
        messages = [
            Message(
                id="0",
                role="assistant",
                peer_id=peer_id,
                parts=[TextPart(text="Started writing. "), TextPart(text="Keep spacing.")],
            ),
            Message(
                id="1",
                role="assistant",
                peer_id=peer_id,
                parts=[ToolPart(tool_name="write", tool_status="running")],
            ),
            Message(
                id="2",
                role="user",
                peer_id=peer_id,
                parts=[ToolPart(tool_name="write", tool_status="completed", tool_output="OK")],
            ),
            Message(
                id="3",
                role="assistant",
                peer_id=peer_id,
                parts=[TextPart(text="Finished writing."), ToolPart(tool_name="write")],
            ),
        ]
        original = deepcopy(messages)
        context = ExtractContext(messages)
        speaker = f"assistant [peer={peer_id}]" if peer_id else "assistant"
        expected = (
            f"**{speaker}**: Started writing. Keep spacing.\n**{speaker}**: Finished writing."
        )

        assert context.get_event_content("0-3", "Summary", 0) == expected
        assert context.get_event_content("0,3", "Summary", 0) == expected.replace("\n", "\n...\n")
        assert context.read_message_ranges("1-2").elements == [messages[1:3]]
        assert messages == original

        registry = MemoryTypeRegistry(load_schemas=False)
        registry.load_from_yaml(str(builtin_memory_templates_dir() / "events.yaml"))
        rendered = MemoryFileUtils.write(
            MemoryFile(extra_fields={"summary": "Summary", "ranges": "0-3"}),
            content_template=registry.get("events").content_template,
            extract_context=context,
        )
        assert expected in rendered
        assert not any(line.strip() == f"**{speaker}**:" for line in rendered.splitlines())

    @pytest.mark.parametrize("peer_id", [None, "project-peer"])
    @pytest.mark.parametrize(
        "parts",
        [
            pytest.param([], id="no-parts"),
            pytest.param([TextPart(text="")], id="empty-text"),
            pytest.param([TextPart(text=" \t\n")], id="whitespace-text"),
            pytest.param([ToolPart(tool_name="read", tool_status="running")], id="tool-call"),
            pytest.param(
                [ToolPart(tool_name="read", tool_status="completed", tool_output="OK")],
                id="tool-result",
            ),
        ],
    )
    def test_extract_context_event_content_skips_empty_bodies(self, peer_id, parts):
        context = ExtractContext([Message(id="0", role="user", peer_id=peer_id, parts=parts)])

        assert context.read_message_ranges("0").pretty_print() == ""
        assert context.get_event_content("0", "", 0) == ""
        assert context.get_event_content("0", "Summary", 0) == "Summary"

    @pytest.mark.parametrize("peer_id", [None, "project-peer"])
    def test_extract_context_event_content_preserves_chunks_around_tool_messages(self, peer_id):
        text = "A long source message with several sentences. " * 12
        messages = [
            Message(id="0", role="assistant", peer_id=peer_id, parts=[TextPart(text=text)]),
            Message(id="1", role="assistant", peer_id=peer_id, parts=[ToolPart(tool_name="read")]),
            Message(id="2", role="user", peer_id=peer_id, parts=[TextPart(text="Confirmed.")]),
        ]
        context = ExtractContext(messages)

        assert len(context.messages) > len(messages)
        assistant_speaker = f"assistant [peer={peer_id}]" if peer_id else "assistant"
        user_speaker = f"user [peer={peer_id}]" if peer_id else "user"
        assert context.get_event_content(f"0-{len(context.messages) - 1}", "", 0) == (
            f"**{assistant_speaker}**: {text}\n**{user_speaker}**: Confirmed."
        )

    def test_create(self):
        """Test creating a MemoryUpdater."""
        updater = MemoryUpdater()

        assert updater is not None
        assert updater._viking_fs is None
        assert updater._registry is None

    def test_create_with_registry(self):
        """Test creating a MemoryUpdater with registry."""
        registry = MemoryTypeRegistry()
        updater = MemoryUpdater(registry)

        assert updater._registry == registry

    @pytest.mark.asyncio
    async def test_memory_changes_submit_one_refresh_per_directory(self):
        updater = MemoryUpdater()
        ctx = RequestContext(user=UserIdentifier("acme", "alice"), role=Role.USER)
        directory = "viking://user/alice/memories/events"
        with patch(
            "openviking.storage.queuefs.semantic_ops.directory_refresh.enqueue_directory_refresh",
            new_callable=AsyncMock,
        ) as submit:
            await updater._submit_directory_changes({f"{directory}/a.md", f"{directory}/b.md"}, ctx)
        submit.assert_awaited_once_with(directory, 2, ctx=ctx)

    @pytest.mark.asyncio
    async def test_generate_events_overview_without_extract_context_uses_summary_or_filename(self):
        directory = "viking://user/alice/memories/events/2026/06/16"
        event_uri = f"{directory}/kept.md"
        files = {
            event_uri: MemoryFileUtils.write(
                MemoryFile(
                    uri=event_uri,
                    content="Kept event.",
                    memory_type="events",
                    extra_fields={"summary": "kept event"},
                )
            ),
            f"{directory}/plain.md": "Plain event.",
        }

        async def read_file(uri, **kwargs):
            if uri not in files:
                raise FileNotFoundError(uri)
            return files[uri]

        template = "# Events Overview\n{% for item in items %}\n- [{{ item.file_content.summary|default(item.file_name, true) }}](./{{ item.file_name }})\n{% endfor %}"
        registry = MemoryTypeRegistry(load_schemas=False)
        registry.load_from_yaml(str(builtin_memory_templates_dir() / "events.yaml"))
        schema = registry.get("events")
        schema.overview_template = template
        schema.abstract_template = "Event memories."
        model = AsyncMock(side_effect=AssertionError("directory refresh must use stored fields"))
        processor = SemanticProcessor(vlm_resolver=SimpleNamespace(get_vlm=model))
        ctx = RequestContext(user=UserIdentifier("acme", "alice"), role=Role.USER)
        with (
            patch(
                "openviking.storage.queuefs.semantic_processor.get_viking_fs",
                return_value=SimpleNamespace(read_file=read_file),
            ),
            patch(
                "openviking.session.memory.memory_type_registry.get_default_registry",
                return_value=registry,
            ),
            patch(
                "openviking.storage.queuefs.semantic_processor.get_openviking_config",
                return_value=SimpleNamespace(
                    semantic=SemanticConfig(), output_language_override="en"
                ),
            ),
        ):
            result = await processor._generate_directory_semantics(
                directory,
                [
                    {"name": "kept.md", "summary": "Kept event."},
                    {"name": "plain.md", "summary": "Plain event."},
                ],
                [],
                ctx=ctx,
                total_entries=2,
            )
        assert result.abstract == "Event memories."
        assert "- [kept event](./kept.md)" in result.overview
        assert "- [plain.md](./plain.md)" in result.overview
        assert "Directory navigation" in result.overview
        assert "Access guide" in result.overview
        assert "# Events Overview" not in result.overview
        model.assert_not_awaited()

    @pytest.mark.asyncio
    async def test_memory_refresh_uses_builtin_directory_templates_without_model(self):
        registry = MemoryTypeRegistry(load_schemas=False)
        memory_dir = builtin_memory_templates_dir()
        ctx = RequestContext(user=UserIdentifier("acme", "alice"), role=Role.USER)
        model = AsyncMock(side_effect=AssertionError("directory refresh must use stored fields"))
        processor = SemanticProcessor(vlm_resolver=SimpleNamespace(get_vlm=model))
        processor._vectorize_directory = AsyncMock(return_value={0, 1})
        processor._vectorize_single_file = AsyncMock(
            side_effect=AssertionError("directory refresh must not index the memory file again")
        )
        cases = [
            ("cases", "cases", "merged_case.md", "Merged into another case.", "Past problems"),
            ("entities", "entities/动漫角色", "越前龙马.md", "A tennis character.", "动漫角色"),
            (
                "preferences",
                "preferences/alice",
                "workflow.md",
                "Prefers concise updates.",
                "Long-term preferences for alice",
            ),
        ]
        for memory_type, relative_dir, filename, content, abstract in cases:
            registry.load_from_yaml(str(memory_dir / f"{memory_type}.yaml"))
            directory = f"viking://user/alice/memories/{relative_dir}"
            file_uri = f"{directory}/{filename}"

            class MemoryFS(_FakeFS):
                async def read_file(self, uri, ctx=None):
                    if uri not in self.files:
                        raise FileNotFoundError(uri)
                    return self.files[uri]

            fs = MemoryFS({file_uri: content})
            fs.exists = AsyncMock(return_value=True)
            fs.ls = AsyncMock(return_value=[{"name": filename, "isDir": False}])
            config = SimpleNamespace(semantic=SemanticConfig(), output_language_override="en")
            # A delete refresh does not carry a changed-file list. It still
            # needs the sampled files that remain in the directory.
            changes = None if memory_type == "entities" else {"modified": [file_uri]}
            with (
                patch(
                    "openviking.storage.queuefs.semantic_processor.get_viking_fs",
                    return_value=fs,
                ),
                patch(
                    "openviking.storage.queuefs.semantic_executor.get_viking_fs",
                    return_value=fs,
                ),
                patch(
                    "openviking.storage.queuefs.semantic_processor.get_openviking_config",
                    return_value=config,
                ),
                patch(
                    "openviking.session.memory.memory_type_registry.get_default_registry",
                    return_value=registry,
                ),
                patch(
                    "openviking.storage.queuefs.semantic_executor.get_openviking_config",
                    return_value=config,
                ),
            ):
                executor = SemanticTreeExecutor(
                    processor,
                    "memory",
                    1,
                    ctx,
                    target_uri=directory,
                    recursive=False,
                    incremental_update=changes is not None,
                    changes=changes,
                    generation_trigger="directory_refresh",
                )
                await executor.run(directory)
            overview = parse_abstract_overview(fs.files[f"{directory}/.overview.md"]).body
            l0 = parse_abstract_overview(fs.files[f"{directory}/.abstract.md"])
            assert filename in overview
            assert "no such element" not in overview
            assert abstract in l0.body
            assert abstract in overview
            assert l0.metadata["maintenance"] == "manual"
            assert "Access guide" in overview
        model.assert_not_awaited()
        processor._vectorize_single_file.assert_not_awaited()

    @pytest.mark.asyncio
    async def test_apply_operations_preserves_pre_resolved_multi_uris_for_new_page_ids(self):
        registry = MagicMock()
        registry.get.return_value = MemoryTypeSchema(
            memory_type="entities",
            description="entity memory",
            directory="viking://user/{{ user_space }}/memories/entities",
            filename_template="{{ name }}.md",
            fields=[],
        )

        updater = MemoryUpdater(registry=registry)
        updater._get_viking_fs = MagicMock(return_value=MagicMock())
        updater._apply_upsert = AsyncMock(return_value=None)
        updater._vectorize_memories = AsyncMock()
        updater._submit_directory_changes = AsyncMock()

        alice_uri = "viking://user/alice/memories/entities/SharedFact.md"
        bob_uri = "viking://user/bob/memories/entities/SharedFact.md"
        operation = ResolvedOperation(
            memory_fields={"name": "SharedFact", "content": "shared content"},
            memory_type="entities",
            uris=[alice_uri, bob_uri],
            page_id=100,
        )
        operations = ResolvedOperations(
            upsert_operations=[operation],
            delete_file_contents=[],
            errors=[],
        )

        extract_context = ExtractContext([])
        extract_context.page_id_map.register_new_page_id(alice_uri, 100)
        extract_context.page_id_map.register_new_page_id(bob_uri, 100)
        isolation_handler = MagicMock()

        ctx = RequestContext(user=UserIdentifier("acme", "alice"), role=Role.USER)

        result = await updater.apply_operations(
            operations=operations,
            ctx=ctx,
            extract_context=extract_context,
            isolation_handler=isolation_handler,
        )

        assert set(operation.uris) == {alice_uri, bob_uri}
        assert set(result.written_uris) == {alice_uri, bob_uri}
        assert updater._vectorize_memories.await_args.kwargs["search_tags_by_uri"] == {
            alice_uri: ["memory_type=entities"],
            bob_uri: ["memory_type=entities"],
        }
        isolation_handler.calculate_memory_uris.assert_not_called()

    @pytest.mark.asyncio
    async def test_apply_operations_isolates_unresolved_uris(self):
        registry = MagicMock()
        registry.get.return_value = MemoryTypeSchema(
            memory_type="events",
            description="event memory",
            directory="viking://user/{{ user_space }}/memories/events",
            filename_template="{{ event_name }}.md",
            fields=[],
        )

        updater = MemoryUpdater(registry=registry)
        updater._get_viking_fs = MagicMock(return_value=MagicMock())
        updater._apply_upsert = AsyncMock(return_value=None)
        updater._sync_resource_refs_for_result = AsyncMock()
        updater._vectorize_memories = AsyncMock()
        updater._submit_directory_changes = AsyncMock()

        resolved_uri = "viking://user/alice/memories/events/resolved.md"
        operations = ResolvedOperations(
            upsert_operations=[
                ResolvedOperation(
                    memory_fields={"event_name": "resolved", "summary": "resolved event"},
                    memory_type="events",
                    uris=[resolved_uri],
                    page_id=101,
                ),
                ResolvedOperation(
                    memory_fields={"event_name": "unresolved", "summary": "unresolved event"},
                    memory_type="events",
                    uris=[],
                    page_id=102,
                ),
            ],
            delete_file_contents=[],
            errors=[],
        )
        ctx = RequestContext(user=UserIdentifier("acme", "alice"), role=Role.USER)

        result = await updater.apply_operations(operations=operations, ctx=ctx)

        assert result.written_uris == [resolved_uri]
        assert len(result.errors) == 1
        error_target, error = result.errors[0]
        assert error_target == "events(page_id=102)"
        assert str(error) == "Missing resolved URI"

    @pytest.mark.asyncio
    async def test_apply_operations_reports_expected_empty_uri_as_skip(self):
        updater = MemoryUpdater(registry=MagicMock())
        updater._get_viking_fs = MagicMock(return_value=MagicMock())
        updater._apply_upsert = AsyncMock(return_value=None)
        updater._sync_resource_refs_for_result = AsyncMock()
        updater._vectorize_memories = AsyncMock()
        updater._submit_directory_changes = AsyncMock()
        operation = ResolvedOperation(
            memory_fields={"peer_id": "web-visitor-alice"},
            memory_type="preferences",
            uris=[],
            page_id=102,
            resolution_skip=MemoryOperationSkip(
                reason_code=MemoryOperationSkipCode.PEER_NOT_ALLOWED,
                reason="Target peer is outside the allowed memory scope",
            ),
        )
        operations = ResolvedOperations(
            upsert_operations=[operation],
            delete_file_contents=[],
            errors=[],
        )
        ctx = RequestContext(user=UserIdentifier("acme", "alice"), role=Role.USER)

        with (
            patch("openviking.session.memory.memory_updater.tracer.info") as tracer_info,
            patch("openviking.session.memory.memory_updater.tracer.error") as tracer_error,
        ):
            result = await updater.apply_operations(operations=operations, ctx=ctx)

        assert result.errors == []
        assert len(result.skipped_operations) == 1
        assert result.skipped_operations[0].reason_code == (
            MemoryOperationSkipCode.PEER_NOT_ALLOWED
        )
        updater._apply_upsert.assert_not_awaited()
        tracer_error.assert_not_called()
        tracer_info.assert_any_call(
            "Skipping memory operation by resolution policy: "
            "memory_type=preferences page_id=102 reason_code=peer_not_allowed"
        )

    @pytest.mark.asyncio
    async def test_apply_operations_skips_deletes_when_replacement_uri_is_unresolved(self):
        registry = MagicMock()
        registry.get.return_value = MemoryTypeSchema(
            memory_type="events",
            description="event memory",
            directory="viking://user/{{ user_space }}/memories/events",
            filename_template="{{ event_name }}.md",
            fields=[],
        )

        updater = MemoryUpdater(registry=registry)
        updater._get_viking_fs = MagicMock(return_value=MagicMock())
        updater._apply_upsert = AsyncMock(return_value=None)
        updater._apply_delete = AsyncMock()
        updater._sync_resource_refs_for_result = AsyncMock()
        updater._vectorize_memories = AsyncMock()
        updater._submit_directory_changes = AsyncMock()

        resolved_uri = "viking://user/alice/memories/events/resolved.md"
        old_uri = "viking://user/alice/memories/events/old.md"
        operations = ResolvedOperations(
            upsert_operations=[
                ResolvedOperation(
                    memory_fields={"event_name": "resolved", "summary": "resolved event"},
                    memory_type="events",
                    uris=[resolved_uri],
                    page_id=101,
                ),
                ResolvedOperation(
                    memory_fields={
                        "event_name": "replacement",
                        "summary": "replacement event",
                    },
                    memory_type="events",
                    uris=[],
                    page_id=102,
                ),
            ],
            delete_file_contents=[MemoryFile(uri=old_uri, extra_fields={"memory_type": "events"})],
            errors=[],
        )
        ctx = RequestContext(user=UserIdentifier("acme", "alice"), role=Role.USER)

        result = await updater.apply_operations(operations=operations, ctx=ctx)

        assert result.written_uris == [resolved_uri]
        assert result.deleted_uris == []
        assert [(target, str(error)) for target, error in result.errors] == [
            ("events(page_id=102)", "Missing resolved URI"),
            (old_uri, "Skipped delete because batch contains unresolved upsert URIs"),
        ]
        updater._apply_delete.assert_not_awaited()

    @pytest.mark.asyncio
    async def test_apply_operations_preserves_legacy_delete_suppression_for_expected_skip(self):
        updater = MemoryUpdater(registry=MagicMock())
        updater._get_viking_fs = MagicMock(return_value=MagicMock())
        updater._apply_upsert = AsyncMock(return_value=None)
        updater._apply_delete = AsyncMock()
        updater._sync_resource_refs_for_result = AsyncMock()
        updater._vectorize_memories = AsyncMock()
        updater._submit_directory_changes = AsyncMock()
        old_uri = "viking://user/alice/memories/preferences/old.md"
        operations = ResolvedOperations(
            upsert_operations=[
                ResolvedOperation(
                    memory_fields={"ranges": "99"},
                    memory_type="preferences",
                    uris=[],
                    page_id=102,
                    resolution_skip=MemoryOperationSkip(
                        reason_code=MemoryOperationSkipCode.INVALID_RANGES,
                        reason="Message ranges are malformed or out of bounds",
                    ),
                )
            ],
            delete_file_contents=[
                MemoryFile(uri=old_uri, extra_fields={"memory_type": "preferences"})
            ],
            errors=[],
        )
        ctx = RequestContext(user=UserIdentifier("acme", "alice"), role=Role.USER)

        result = await updater.apply_operations(operations=operations, ctx=ctx)

        assert [(target, str(error)) for target, error in result.errors] == [
            (old_uri, "Skipped delete because batch contains unresolved upsert URIs")
        ]
        assert [item.reason_code for item in result.skipped_operations] == [
            MemoryOperationSkipCode.INVALID_RANGES,
        ]
        updater._apply_delete.assert_not_awaited()

    @pytest.mark.asyncio
    async def test_apply_operations_matches_overview_directory_from_resolved_user_uri(self):
        """Overview generation should use the resolved user memory directory."""
        memory_type = "preferences"
        schema_directory = "viking://user/{{ user_space }}/memories/preferences"
        resolved_uri = "viking://user/alice/memories/preferences/theme.md"
        schema = MemoryTypeSchema(
            memory_type=memory_type,
            description=f"{memory_type} memory",
            directory=schema_directory,
            filename_template="{{ name }}.md",
            fields=[],
            overview_template="overview",
        )
        registry = MagicMock()
        registry.list_all.return_value = [schema]

        updater = MemoryUpdater(registry=registry)
        updater._get_viking_fs = MagicMock(return_value=MagicMock())
        updater._apply_upsert = AsyncMock(return_value=False)
        updater._vectorize_memories = AsyncMock()
        updater._submit_directory_changes = AsyncMock()

        resolved = ResolvedOperations(
            upsert_operations=[
                ResolvedOperation(
                    memory_fields={"name": "demo"},
                    memory_type=memory_type,
                    uris=[resolved_uri],
                )
            ],
            delete_file_contents=[],
            errors=[],
        )

        ctx = RequestContext(
            user=UserIdentifier("acme", "alice"),
            role=Role.USER,
        )

        result = await updater.apply_operations(operations=resolved, ctx=ctx)

        assert result.written_uris == [resolved_uri]
        updater._submit_directory_changes.assert_awaited_once_with(
            {resolved_uri},
            ctx,
        )

    @pytest.mark.asyncio
    async def test_apply_operations_skips_link_updates_for_deleted_uris(self, monkeypatch):
        deleted_uri = "viking://user/user_sample_3/memories/experiences/old.md"
        written_uri = "viking://user/user_sample_3/memories/experiences/new.md"

        schema = MemoryTypeSchema(
            memory_type="experiences",
            description="experience memory",
            directory="viking://user/{{ user_space }}/memories/experiences",
            filename_template="{{ experience_name }}.md",
            fields=[],
            overview_template="overview",
        )
        registry = MagicMock()
        registry.get.return_value = schema

        updater = MemoryUpdater(registry=registry)
        updater._vectorize_memories = AsyncMock()
        updater._submit_directory_changes = AsyncMock()

        mock_viking_fs = MagicMock()

        live_uris = {deleted_uri, written_uri}

        async def mock_read_file(uri, **kwargs):
            assert uri in live_uris, f"{uri} was read after deletion"
            return MemoryFileUtils.write(MemoryFile(uri=uri, content="memory content"))

        mock_viking_fs.read_file = AsyncMock(side_effect=mock_read_file)
        mock_viking_fs.write_file = AsyncMock()
        updater._get_viking_fs = MagicMock(return_value=mock_viking_fs)

        resolved = ResolvedOperations(
            upsert_operations=[
                ResolvedOperation(
                    memory_fields={"experience_name": "new"},
                    memory_type="experiences",
                    uris=[written_uri],
                )
            ],
            delete_file_contents=[
                MemoryFile(uri=deleted_uri, extra_fields={"memory_type": "experiences"})
            ],
            errors=[],
            resolved_links=[
                StoredLink(
                    from_uri=deleted_uri,
                    to_uri=written_uri,
                )
            ],
        )

        async def mock_apply_upsert(resolved_op, ctx, extract_context=None, **kwargs):
            return None

        async def mock_apply_delete(uri, ctx, **kwargs):
            live_uris.remove(uri)

        updater._apply_upsert = AsyncMock(side_effect=mock_apply_upsert)
        updater._apply_delete = AsyncMock(side_effect=mock_apply_delete)

        ctx = RequestContext(user=UserIdentifier("acme", "alice"), role=Role.USER)

        result = await updater.apply_operations(operations=resolved, ctx=ctx)

        assert result.written_uris == [written_uri]
        assert result.deleted_uris == [deleted_uri]
        assert live_uris == {written_uri}
        assert result.errors == []
        assert deleted_uri not in [
            call.args[0] for call in mock_viking_fs.write_file.await_args_list
        ]

    @pytest.mark.asyncio
    async def test_apply_operations_skips_case_only_delete_conflicting_with_upsert(self):
        written_uri = "viking://user/conv-26/memories/entities/person/melanie.md"
        deleted_uri = "viking://user/conv-26/memories/entities/person/Melanie.md"

        schema = MemoryTypeSchema(
            memory_type="entities",
            description="entity memory",
            directory="viking://user/{{ user_space }}/memories/entities",
            filename_template="{{ category }}/{{ name }}.md",
            fields=[],
            overview_template="overview",
        )
        registry = MagicMock()
        registry.get.return_value = schema

        updater = MemoryUpdater(registry=registry)
        updater._get_viking_fs = MagicMock(return_value=MagicMock())
        updater._apply_upsert = AsyncMock(return_value=None)
        updater._apply_delete = AsyncMock()
        updater._vectorize_memories = AsyncMock()
        updater._submit_directory_changes = AsyncMock()

        resolved = ResolvedOperations(
            upsert_operations=[
                ResolvedOperation(
                    memory_fields={"category": "person", "name": "melanie"},
                    memory_type="entities",
                    uris=[written_uri],
                )
            ],
            delete_file_contents=[
                MemoryFile(uri=deleted_uri, extra_fields={"memory_type": "entities"})
            ],
            errors=[],
        )
        ctx = RequestContext(user=UserIdentifier("acme", "conv-26"), role=Role.USER)

        result = await updater.apply_operations(operations=resolved, ctx=ctx)

        assert result.written_uris == [written_uri]
        assert result.deleted_uris == []
        updater._apply_delete.assert_not_awaited()

    @pytest.mark.asyncio
    async def test_apply_operations_remaps_deleted_links_to_replacement(self):
        deleted_uri = "viking://user/u/memories/preferences/Evan/hobby_preferences.md"
        intermediate_uri = "viking://user/u/memories/preferences/Evan/hobbies.md"
        replacement_uri = "viking://user/u/memories/preferences/Evan/interests.md"
        profile_uri = "viking://user/u/memories/profile.md"

        schema = MemoryTypeSchema(
            memory_type="preferences",
            description="preference memory",
            directory="viking://user/{{ user_space }}/memories/preferences",
            filename_template="{{ name }}.md",
            fields=[],
            overview_template="overview",
        )
        registry = MagicMock()
        registry.get.return_value = schema

        deleted_file = MemoryFile(
            uri=deleted_uri,
            content="old hobby preferences",
            memory_type="preferences",
            links=[
                {
                    "from_uri": deleted_uri,
                    "to_uri": profile_uri,
                    "link_type": "related_to",
                    "weight": 0.8,
                    "match_text": "hobby",
                    "description": "old link",
                }
            ],
        )
        intermediate_file = MemoryFile(
            uri=intermediate_uri,
            content="new hobbies",
            memory_type="preferences",
        )
        replacement_file = MemoryFile(
            uri=replacement_uri,
            content="new interests",
            memory_type="preferences",
        )
        profile_file = MemoryFile(
            uri=profile_uri,
            content="profile",
            memory_type="profile",
            backlinks=[
                {
                    "from_uri": deleted_uri,
                    "to_uri": profile_uri,
                    "link_type": "related_to",
                    "weight": 0.8,
                    "match_text": "hobby",
                    "description": "old link",
                }
            ],
        )
        files = {
            deleted_uri: MemoryFileUtils.write(deleted_file),
            intermediate_uri: MemoryFileUtils.write(intermediate_file),
            replacement_uri: MemoryFileUtils.write(replacement_file),
            profile_uri: MemoryFileUtils.write(profile_file),
        }

        mock_viking_fs = MagicMock()
        mock_viking_fs.read_file = AsyncMock(side_effect=lambda uri, ctx=None: files[uri])

        async def write_file(uri, content, ctx=None, **kwargs):
            files[uri] = content

        mock_viking_fs.write_file = AsyncMock(side_effect=write_file)
        updater = MemoryUpdater(registry=registry)
        updater._get_viking_fs = MagicMock(return_value=mock_viking_fs)
        updater._apply_upsert = AsyncMock(return_value=None)
        updater._apply_delete = AsyncMock()
        updater._vectorize_memories = AsyncMock()
        updater._submit_directory_changes = AsyncMock()

        resolved = ResolvedOperations(
            upsert_operations=[
                ResolvedOperation(
                    memory_fields={"name": "hobbies"},
                    memory_type="preferences",
                    uris=[replacement_uri],
                )
            ],
            delete_file_contents=[deleted_file, intermediate_file],
            errors=[],
            resolved_links=[
                StoredLink(
                    from_uri=deleted_uri,
                    to_uri=profile_uri,
                    link_type="related_to",
                    weight=0.9,
                    match_text="hobby",
                    description="in-flight link",
                )
            ],
            delete_replacements={
                deleted_uri: intermediate_uri,
                intermediate_uri: replacement_uri,
            },
        )

        ctx = RequestContext(user=UserIdentifier("acme", "alice"), role=Role.USER)

        result = await updater.apply_operations(operations=resolved, ctx=ctx)

        assert result.written_uris == [replacement_uri]
        assert result.deleted_uris == [deleted_uri, intermediate_uri]
        assert resolved.resolved_links[0].from_uri == replacement_uri
        profile = MemoryFileUtils.read(files[profile_uri], uri=profile_uri)
        assert {(link["from_uri"], link["to_uri"]) for link in profile.backlinks} == {
            (replacement_uri, profile_uri)
        }

    @pytest.mark.asyncio
    @pytest.mark.parametrize("rename", [False, True], ids=["update", "rename"])
    async def test_apply_operations_preserves_unmodified_fields_on_update_or_rename(self, rename):
        source_uri = "viking://user/u/memories/entities/person/阿珍.md"
        target_uri = "viking://user/u/memories/entities/person/陈静娴.md" if rename else source_uri
        profile_uri = "viking://user/u/memories/profile.md"
        schema = MemoryTypeSchema(
            memory_type="entities",
            directory="viking://user/{{ user_space }}/memories/entities",
            filename_template="{{ category }}/{{ name }}.md",
            fields=[
                MemoryField(
                    name="category",
                    field_type=FieldType.STRING,
                    merge_op=MergeOp.REPLACE,
                ),
                MemoryField(
                    name="name",
                    field_type=FieldType.STRING,
                    merge_op=MergeOp.REPLACE,
                ),
                MemoryField(
                    name="content",
                    field_type=FieldType.STRING,
                    merge_op=MergeOp.PATCH,
                ),
            ],
        )
        registry = MemoryTypeRegistry(load_schemas=False)
        registry.register(schema)
        old_file = MemoryFile(
            uri=source_uri,
            memory_type="entities",
            content="大学室友，仗义借钱。",
            extra_fields={
                "category": "person",
                "name": "阿珍",
                "custom_metadata": "keep",
                "source_extraction_id": "old_extraction",
                "last_update_trace_id": "old_trace",
                "version": 3,
            },
            links=[
                {
                    "from_uri": source_uri,
                    "to_uri": profile_uri,
                    "link_type": "related_to",
                    "weight": 0.8,
                    "match_text": "室友",
                    "description": "关系",
                }
            ],
        )
        profile_file = MemoryFile(
            uri=profile_uri,
            memory_type="profile",
            content="小美",
            backlinks=list(old_file.links),
        )
        store = {
            source_uri: MemoryFileUtils.write(old_file),
            profile_uri: MemoryFileUtils.write(profile_file),
        }
        mock_viking_fs = MagicMock()

        async def read_file(uri, **kwargs):
            if uri not in store:
                raise NotFoundError(uri, "file")
            return store[uri]

        async def write_file(uri, content, **kwargs):
            store[uri] = content

        async def rm(uri, **kwargs):
            store.pop(uri, None)

        mock_viking_fs.read_file = AsyncMock(side_effect=read_file)
        mock_viking_fs.write_file = AsyncMock(side_effect=write_file)
        mock_viking_fs.rm = AsyncMock(side_effect=rm)
        updater = MemoryUpdater(registry=registry)
        updater._get_viking_fs = MagicMock(return_value=mock_viking_fs)
        updater._sync_resource_refs_for_result = AsyncMock()
        updater._vectorize_memories = AsyncMock()
        updater._submit_directory_changes = AsyncMock()
        operations = ResolvedOperations(
            upsert_operations=[
                ResolvedOperation(
                    old_memory_file_content=old_file,
                    memory_fields={"name": "陈静娴"} if rename else {"content": "近况更新。"},
                    memory_type="entities",
                    uris=[target_uri],
                    source=MemoryOperationSource(
                        extraction_id="new_extraction", trace_id="new_trace"
                    ),
                )
            ],
            delete_file_contents=[],
            errors=[],
        )

        ctx = MagicMock()
        result = await updater.apply_operations(operations, ctx)

        assert result.written_uris == ([target_uri] if rename else [])
        assert result.deleted_uris == ([source_uri] if rename else [])
        assert (source_uri not in store) == rename
        migrated = MemoryFileUtils.read(store[target_uri], uri=target_uri)
        assert migrated.plain_content() == ("大学室友，仗义借钱。" if rename else "近况更新。")
        assert migrated.extra_fields["category"] == "person"
        assert migrated.extra_fields["name"] == ("陈静娴" if rename else "阿珍")
        assert migrated.extra_fields["custom_metadata"] == "keep"
        assert migrated.extra_fields["source_extraction_id"] == "new_extraction"
        assert migrated.extra_fields["last_update_trace_id"] == "new_trace"
        assert migrated.extra_fields["version"] == 4
        assert migrated.links[0]["from_uri"] == target_uri
        profile = MemoryFileUtils.read(store[profile_uri], uri=profile_uri)
        assert profile.backlinks[0]["from_uri"] == target_uri
        assert operations.delete_replacements == ({source_uri: target_uri} if rename else {})

    @pytest.mark.asyncio
    async def test_apply_operations_rename_reads_latest_source_under_lock(self):
        source_uri = "viking://user/u/memories/entities/person/阿珍.md"
        target_uri = "viking://user/u/memories/entities/person/陈静娴.md"
        stale_file = MemoryFile(
            uri=source_uri,
            memory_type="entities",
            content="stale fact",
            extra_fields={"category": "person", "name": "阿珍", "version": 1},
        )
        current_file = stale_file.model_copy(
            update={
                "content": "stale fact; concurrent fact",
                "extra_fields": {
                    "category": "person",
                    "name": "阿珍",
                    "version": 2,
                },
            }
        )
        store = {source_uri: MemoryFileUtils.write(current_file)}
        mock_viking_fs = MagicMock()

        async def read_file(uri, **kwargs):
            if uri not in store:
                raise NotFoundError(uri, "file")
            return store[uri]

        async def write_file(uri, content, **kwargs):
            store[uri] = content

        async def rm(uri, **kwargs):
            store.pop(uri, None)

        mock_viking_fs.read_file = AsyncMock(side_effect=read_file)
        mock_viking_fs.write_file = AsyncMock(side_effect=write_file)
        mock_viking_fs.rm = AsyncMock(side_effect=rm)
        schema = MemoryTypeSchema(
            memory_type="entities",
            fields=[
                MemoryField(name="name", field_type=FieldType.STRING, merge_op=MergeOp.REPLACE),
                MemoryField(name="content", field_type=FieldType.STRING, merge_op=MergeOp.PATCH),
            ],
        )
        registry = MemoryTypeRegistry(load_schemas=False)
        registry.register(schema)
        updater = MemoryUpdater(registry=registry)
        updater._get_viking_fs = MagicMock(return_value=mock_viking_fs)
        updater._sync_resource_refs_for_result = AsyncMock()
        updater._vectorize_memories = AsyncMock()
        updater._submit_directory_changes = AsyncMock()
        operations = ResolvedOperations(
            upsert_operations=[
                ResolvedOperation(
                    old_memory_file_content=stale_file,
                    memory_fields={"name": "陈静娴"},
                    memory_type="entities",
                    uris=[target_uri],
                )
            ],
            delete_file_contents=[],
            errors=[],
        )

        result = await updater.apply_operations(operations, MagicMock())

        assert result.errors == []
        migrated = MemoryFileUtils.read(store[target_uri], uri=target_uri)
        assert migrated.plain_content() == "stale fact; concurrent fact"
        assert migrated.extra_fields["version"] == 3

    @pytest.mark.asyncio
    @pytest.mark.parametrize("target_content", ["occupied", ""])
    async def test_apply_operations_rejects_occupied_rename_target_before_writes(
        self, target_content
    ):
        source_uri = "viking://user/u/memories/entities/person/阿珍.md"
        target_uri = "viking://user/u/memories/entities/person/陈静娴.md"
        old_file = MemoryFile(uri=source_uri, memory_type="entities", content="source")
        mock_viking_fs = MagicMock()
        mock_viking_fs.read_file = AsyncMock(return_value=target_content)
        updater = MemoryUpdater(registry=MagicMock())
        updater._get_viking_fs = MagicMock(return_value=mock_viking_fs)
        updater._apply_upsert = AsyncMock()
        updater._apply_delete = AsyncMock()
        operations = ResolvedOperations(
            upsert_operations=[
                ResolvedOperation(
                    old_memory_file_content=old_file,
                    memory_fields={"name": "陈静娴"},
                    memory_type="entities",
                    uris=[target_uri],
                )
            ],
            delete_file_contents=[],
            errors=[],
        )

        result = await updater.apply_operations(operations, MagicMock())

        assert len(result.errors) == 1
        assert isinstance(result.errors[0][1], ConflictError)
        updater._apply_upsert.assert_not_awaited()
        updater._apply_delete.assert_not_awaited()

    @staticmethod
    def _case_only_cards(kind: str = "entities"):
        if kind == "entities":
            src_dir, dst_dir, identity, dir_field, fname = (
                "Tools",
                "tools",
                {"name": "probe"},
                "category",
                "probe.md",
            )
        else:
            src_dir, dst_dir, identity, dir_field, fname = (
                "Alice",
                "alice",
                {"topic": "coffee"},
                "user",
                "coffee.md",
            )
        root = f"viking://user/u/memories/{kind}"
        source = MemoryFile(
            uri=f"{root}/{src_dir}/{fname}",
            memory_type=kind,
            content="Shared fact.",
            extra_fields={**identity, dir_field: src_dir, "version": 1},
        )
        target = MemoryFile(
            uri=f"{root}/{dst_dir}/{fname}",
            memory_type=kind,
            content="Shared fact.",
            extra_fields={**identity, dir_field: dst_dir, "version": 1},
        )
        return source, target

    @staticmethod
    def _case_only_writer(source: MemoryFile, target: MemoryFile, *, aliases=False, lease=True):
        source_dir, target_dir = source.uri.rsplit("/", 1)[0], target.uri.rsplit("/", 1)[0]
        registry = MemoryTypeRegistry(load_schemas=False)
        registry.load_from_yaml(str(builtin_memory_templates_dir() / f"{source.memory_type}.yaml"))
        ctx = RequestContext(user=UserIdentifier("acc", "u"), role=Role.USER)
        files = {target.uri: MemoryFileUtils.write(target)}
        if not aliases:
            files[source.uri] = MemoryFileUtils.write(source)
        key = (lambda u: u.casefold()) if aliases else (lambda u: u)

        def read_file(uri: str, **_):
            if key(uri) not in files:
                raise FileNotFoundError(uri)
            return files[key(uri)]

        fs = MagicMock()
        fs._uri_to_path.side_effect = lambda uri, **_: uri
        fs._normalize_ls_entry.side_effect = lambda entry: entry
        fs._ls_entries = AsyncMock(
            return_value=[
                {"name": u.rsplit("/", 1)[-1], "isDir": True}
                for u in ([target_dir] if aliases else [source_dir, target_dir])
            ]
        )
        fs.read_file = AsyncMock(side_effect=read_file)
        fs.write_file = AsyncMock(side_effect=lambda u, c, **_: files.__setitem__(key(u), c))
        fs.rm = AsyncMock(side_effect=lambda u, **_: files.pop(key(u)))
        updater = MemoryUpdater(registry=registry, transaction_handle=object() if lease else None)
        updater._viking_fs = fs
        updater._submit_directory_changes = AsyncMock()
        plan = DirectoryOperation(source_uri=source_dir, target_uri=target_dir)
        plan._replacement_targets[source.uri] = target.model_copy(deep=True)
        ops = ResolvedOperations(
            upsert_operations=[],
            delete_file_contents=[source],
            delete_replacements={source.uri: target.uri},
            directory_merges=[plan],
            errors=[],
        )
        return updater, ops, ctx, fs, files

    @pytest.mark.asyncio
    async def test_apply_operations_rejects_case_only_uri_rename(self):
        # 1. Ordinary case-only rename without a directory merge plan is rejected.
        source_uri = "viking://user/u/memories/entities/person/Alice.md"
        target_uri = "viking://user/u/memories/entities/person/alice.md"
        old_file = MemoryFile(uri=source_uri, memory_type="entities", content="source")
        mock_viking_fs = MagicMock()
        mock_viking_fs.read_file = AsyncMock()
        updater = MemoryUpdater(registry=MagicMock())
        updater._get_viking_fs = MagicMock(return_value=mock_viking_fs)
        updater._apply_upsert = AsyncMock()
        updater._apply_delete = AsyncMock()
        operations = ResolvedOperations(
            upsert_operations=[
                ResolvedOperation(
                    old_memory_file_content=old_file,
                    memory_fields={"name": "alice"},
                    memory_type="entities",
                    uris=[target_uri],
                )
            ],
            delete_file_contents=[],
            errors=[],
        )

        result = await updater.apply_operations(operations, MagicMock())

        assert len(result.errors) == 1
        assert isinstance(result.errors[0][1], ConflictError)
        assert "Case-only" in str(result.errors[0][1])
        mock_viking_fs.read_file.assert_not_awaited()
        updater._apply_upsert.assert_not_awaited()
        updater._apply_delete.assert_not_awaited()

        # 2. Case-only directory migration moves a card when destination does not exist.
        source, target = self._case_only_cards("entities")
        updater, ops, ctx, _, files = self._case_only_writer(source, target)
        del files[target.uri]
        ops.directory_merges[0]._replacement_targets.clear()
        ops.delete_file_contents, ops.delete_replacements = [], {}
        ops.upsert_operations = [
            ResolvedOperation(
                old_memory_file_content=source,
                memory_type="entities",
                uris=[target.uri],
                memory_fields={"category": "tools"},
                directory_migration=True,
            )
        ]
        move_res = await updater.apply_operations(ops, ctx)
        assert move_res.errors == []
        assert move_res.written_uris == [target.uri]
        assert move_res.deleted_uris == [source.uri]
        assert MemoryFileUtils.read(files[target.uri], uri=target.uri).content == source.content

        # 3. Chained case-only merge + rename checks original target through split_request_by_merge_group.
        renamed_dir = "viking://user/u/memories/entities/archive_tools"
        renamed_uri = f"{renamed_dir}/probe.md"
        for target_changed in (True, False):
            source, target = self._case_only_cards("entities")
            target = target.model_copy(update={"content": f"{source.content}\nAdditional fact."})
            updater, ops, ctx, _, files = self._case_only_writer(source, target)
            ops.directory_merges.append(
                DirectoryOperation(
                    source_uri=target.uri.rsplit("/", 1)[0],
                    target_uri=renamed_dir,
                    operation="rename",
                )
            )
            ops.delete_replacements[source.uri] = renamed_uri
            ops.upsert_operations = [
                ResolvedOperation(
                    old_memory_file_content=target,
                    memory_type="entities",
                    uris=[renamed_uri],
                    memory_fields={"category": "archive_tools"},
                    directory_migration=True,
                )
            ]
            if target_changed:
                files[target.uri] = MemoryFileUtils.write(
                    target.model_copy(update={"content": "Newer target content."})
                )
            before = files.copy()
            [(_, request)] = split_request_by_merge_group(
                MemoryUpdateRequest(operations=ops, messages=[], ctx=ctx)
            )
            chained = await updater.apply_operations(request.operations, ctx)
            assert chained.errors == []
            if target_changed:
                assert chained.deleted_uris == [] and chained.written_uris == []
                assert files == before
            else:
                assert set(chained.deleted_uris) == {source.uri, target.uri}
                assert chained.written_uris == [renamed_uri] and set(files) == {renamed_uri}
                assert (
                    MemoryFileUtils.read(files[renamed_uri], uri=renamed_uri).content
                    == target.content
                )

    @pytest.mark.asyncio
    async def test_apply_operations_keeps_source_when_rename_write_fails(self):
        source_uri = "viking://user/u/memories/entities/person/阿珍.md"
        target_uri = "viking://user/u/memories/entities/person/陈静娴.md"
        old_file = MemoryFile(uri=source_uri, memory_type="entities", content="source")
        mock_viking_fs = MagicMock()
        mock_viking_fs.read_file = AsyncMock(side_effect=NotFoundError(target_uri, "file"))
        updater = MemoryUpdater(registry=MagicMock())
        updater._get_viking_fs = MagicMock(return_value=mock_viking_fs)
        updater._apply_upsert = AsyncMock(side_effect=OSError("write failed"))
        updater._apply_delete = AsyncMock()
        updater._sync_resource_refs_for_result = AsyncMock()
        updater._vectorize_memories = AsyncMock()
        updater._submit_directory_changes = AsyncMock()
        operations = ResolvedOperations(
            upsert_operations=[
                ResolvedOperation(
                    old_memory_file_content=old_file,
                    memory_fields={"name": "陈静娴"},
                    memory_type="entities",
                    uris=[target_uri],
                )
            ],
            delete_file_contents=[],
            errors=[],
        )

        result = await updater.apply_operations(operations, MagicMock())

        assert any(uri == target_uri for uri, _error in result.errors)
        assert result.deleted_uris == []
        updater._apply_delete.assert_not_awaited()

    @pytest.mark.asyncio
    @pytest.mark.parametrize(
        ("read_error", "retryable", "write_first"),
        [
            (OSError(errno.EIO, "transient read failure"), True, False),
            (TimeoutError("read timeout"), True, False),
            (AGFSIoError("storage I/O failure"), True, False),
            (PermissionError("read denied"), False, False),
            (OSError("unclassified read failure"), False, False),
            (TimeoutError("read after earlier write"), True, True),
        ],
    )
    async def test_apply_operations_preserves_memories_when_fresh_reads_fail(
        self, read_error, retryable, write_first
    ):
        source_uri = "viking://user/u/memories/entities/person/阿珍.md"
        target_uri = "viking://user/u/memories/entities/person/陈静娴.md"
        update_uri = "viking://user/u/memories/entities/person/小王.md"
        old_file = MemoryFile(uri=source_uri, memory_type="entities", content="source")
        mock_viking_fs = MagicMock()
        reads = [NotFoundError(target_uri, "file"), read_error]
        if retryable:
            reads.append(read_error)
        reads.extend([FileNotFoundError(), read_error] if write_first else [read_error])
        if retryable:
            reads.append(read_error)
        mock_viking_fs.read_file = AsyncMock(side_effect=reads)
        mock_viking_fs.write_file = AsyncMock()
        registry = MagicMock()
        registry.get.return_value = MemoryTypeSchema(memory_type="entities")
        updater = MemoryUpdater(registry=registry)
        updater._get_viking_fs = MagicMock(return_value=mock_viking_fs)
        updater._apply_delete = AsyncMock()
        updater._sync_resource_refs_for_result = AsyncMock()
        updater._vectorize_memories = AsyncMock()
        updater._submit_directory_changes = AsyncMock()
        operations = ResolvedOperations(
            upsert_operations=[
                ResolvedOperation(
                    old_memory_file_content=old_file,
                    memory_fields={"name": "陈静娴"},
                    memory_type="entities",
                    uris=[target_uri],
                ),
                ResolvedOperation(
                    old_memory_file_content=None
                    if write_first
                    else MemoryFile(
                        uri=update_uri, memory_type="entities", content="stale snapshot"
                    ),
                    memory_fields={"content": "updated"},
                    memory_type="entities",
                    uris=[update_uri, update_uri + ".second"] if write_first else [update_uri],
                ),
            ],
            delete_file_contents=[],
            errors=[],
        )

        result = await updater.apply_operations(operations, MagicMock())

        read_errors = {
            uri: error for uri, error in result.errors if isinstance(error, MemoryReadError)
        }
        failed_update = update_uri + ".second" if write_first else update_uri
        assert set(read_errors) == {target_uri, failed_update}
        assert all(error.__cause__ is read_error for error in read_errors.values())
        assert read_errors[failed_update].retryable is retryable
        assert mock_viking_fs.read_file.await_count == len(reads)
        assert result.written_uris == ([update_uri] if write_first else [])
        assert result.edited_uris == []
        assert mock_viking_fs.write_file.await_count == int(write_first)
        assert result.deleted_uris == []
        updater._apply_delete.assert_not_awaited()

    @pytest.mark.asyncio
    async def test_apply_operations_explicit_merge_to_existing_target_is_allowed(self):
        source_uri = "viking://user/u/memories/entities/person/阿珍.md"
        target_uri = "viking://user/u/memories/entities/person/陈静娴.md"
        event_uri = "viking://user/u/memories/events/2023/04/09/loan.md"
        event_link = {
            "from_uri": event_uri,
            "to_uri": source_uri,
            "link_type": "related_to",
            "weight": 0.8,
            "match_text": "阿珍",
            "description": "source link",
        }
        source_file = MemoryFile(
            uri=source_uri,
            memory_type="entities",
            content="source",
            backlinks=[event_link],
        )
        event_file = MemoryFile(
            uri=event_uri,
            memory_type="events",
            content=(
                "[阿珍](../../../../entities/person/阿珍.md) helped. "
                "[docs](https://example.com/docs) and [notes](./notes.md)."
            ),
            links=[event_link],
        )
        target_file = MemoryFile(uri=target_uri, memory_type="entities", content="merged")
        store = {
            source_uri: MemoryFileUtils.write(source_file),
            target_uri: MemoryFileUtils.write(target_file),
            event_uri: MemoryFileUtils.write(event_file, render_links=False),
        }
        mock_viking_fs = MagicMock()

        async def read_file(uri, **kwargs):
            return store[uri]

        async def write_file(uri, content, **kwargs):
            store[uri] = content

        mock_viking_fs.read_file = AsyncMock(side_effect=read_file)
        mock_viking_fs.write_file = AsyncMock(side_effect=write_file)
        updater = MemoryUpdater(registry=MagicMock())
        updater._get_viking_fs = MagicMock(return_value=mock_viking_fs)
        updater._apply_upsert = AsyncMock()
        updater._apply_delete = AsyncMock()
        updater._sync_resource_refs_for_result = AsyncMock()
        updater._vectorize_memories = AsyncMock()
        updater._submit_directory_changes = AsyncMock()
        operations = ResolvedOperations(
            upsert_operations=[
                ResolvedOperation(
                    old_memory_file_content=target_file,
                    memory_fields={"content": "merged"},
                    memory_type="entities",
                    uris=[target_uri],
                )
            ],
            delete_file_contents=[source_file],
            delete_replacements={source_uri: target_uri},
            errors=[],
        )

        ctx = MagicMock()
        result = await updater.apply_operations(operations, ctx)

        assert result.edited_uris == [target_uri, event_uri]
        assert result.deleted_uris == [source_uri]
        target = MemoryFileUtils.read(store[target_uri], uri=target_uri)
        assert target.backlinks[0]["from_uri"] == event_uri
        assert target.backlinks[0]["to_uri"] == target_uri
        event = MemoryFileUtils.read(store[event_uri], uri=event_uri)
        assert event.links[0]["from_uri"] == event_uri
        assert event.links[0]["to_uri"] == target_uri
        assert "../../../../entities/person/阿珍.md" not in event.content
        assert "[阿珍](../../../../entities/person/陈静娴.md)" in event.content
        assert "[docs](https://example.com/docs)" in event.content
        assert "[notes](./notes.md)" in event.content
        updater._apply_upsert.assert_awaited_once()
        updater._apply_delete.assert_awaited_once_with(source_uri, ctx, lease_ref=None)

    @pytest.mark.asyncio
    async def test_apply_operations_explicit_merge_inherits_source_forward_links(self):
        source_uri = "viking://user/u/memories/entities/person/阿珍.md"
        target_uri = "viking://user/u/memories/entities/person/陈静娴.md"
        profile_uri = "viking://user/u/memories/profile.md"
        source_file = MemoryFile(uri=source_uri, memory_type="entities", content="source")
        source_file.links = [
            {
                "from_uri": source_uri,
                "to_uri": profile_uri,
                "link_type": "related_to",
                "weight": 0.8,
                "match_text": "source",
                "description": "source link",
            }
        ]
        target_file = MemoryFile(uri=target_uri, memory_type="entities", content="merged")
        profile_file = MemoryFile(
            uri=profile_uri,
            memory_type="profile",
            content="profile",
            backlinks=list(source_file.links),
        )
        store = {
            source_uri: MemoryFileUtils.write(source_file),
            target_uri: MemoryFileUtils.write(target_file),
            profile_uri: MemoryFileUtils.write(profile_file),
        }
        mock_viking_fs = MagicMock()

        async def read_file(uri, **kwargs):
            return store[uri]

        async def write_file(uri, content, **kwargs):
            store[uri] = content

        mock_viking_fs.read_file = AsyncMock(side_effect=read_file)
        mock_viking_fs.write_file = AsyncMock(side_effect=write_file)
        updater = MemoryUpdater(registry=MagicMock())
        updater._get_viking_fs = MagicMock(return_value=mock_viking_fs)
        updater._apply_upsert = AsyncMock()
        updater._apply_delete = AsyncMock()
        updater._sync_resource_refs_for_result = AsyncMock()
        updater._vectorize_memories = AsyncMock()
        updater._submit_directory_changes = AsyncMock()
        operations = ResolvedOperations(
            upsert_operations=[
                ResolvedOperation(
                    old_memory_file_content=target_file,
                    memory_fields={"content": "merged"},
                    memory_type="entities",
                    uris=[target_uri],
                )
            ],
            delete_file_contents=[source_file],
            delete_replacements={source_uri: target_uri},
            errors=[],
        )

        ctx = MagicMock()
        result = await updater.apply_operations(operations, ctx)

        assert result.edited_uris == [target_uri, profile_uri]
        assert result.deleted_uris == [source_uri]
        target = MemoryFileUtils.read(store[target_uri], uri=target_uri)
        assert target.links[0]["from_uri"] == target_uri
        assert target.links[0]["to_uri"] == profile_uri
        profile = MemoryFileUtils.read(store[profile_uri], uri=profile_uri)
        assert profile.backlinks[0]["from_uri"] == target_uri
        updater._apply_upsert.assert_awaited_once()
        updater._apply_delete.assert_awaited_once_with(source_uri, ctx, lease_ref=None)

    @pytest.mark.asyncio
    async def test_apply_operations_rename_plus_merge_folds_duplicate_links(self):
        # Same batch renames `old.md` -> `new.md` (implicit rename via URI
        # field change) and merges a duplicate entity `duplicate.md` into the
        # renamed target through an explicit replacement. Only `duplicate.md`
        # holds a link to `profile.md`; the renamed target must inherit it and
        # `profile.md`'s backlink must point at the renamed target.
        old_uri = "viking://user/u/memories/entities/person/old.md"
        new_uri = "viking://user/u/memories/entities/person/new.md"
        duplicate_uri = "viking://user/u/memories/entities/person/duplicate.md"
        profile_uri = "viking://user/u/memories/profile.md"
        duplicate_link = {
            "from_uri": duplicate_uri,
            "to_uri": profile_uri,
            "link_type": "related_to",
            "weight": 0.8,
            "match_text": "duplicate",
            "description": "duplicate-only link",
        }
        old_file = MemoryFile(
            uri=old_uri,
            memory_type="entities",
            content="primary",
            extra_fields={"category": "person", "name": "old"},
        )
        duplicate_file = MemoryFile(
            uri=duplicate_uri,
            memory_type="entities",
            content="alt",
            extra_fields={"category": "person", "name": "duplicate"},
            links=[duplicate_link],
        )
        profile_file = MemoryFile(
            uri=profile_uri,
            memory_type="profile",
            content="profile",
            backlinks=[duplicate_link],
        )
        # `new.md` should not already exist on disk; the renamed target is
        # created by the upsert. Serialize the source files so read_file can
        # produce them lazily.
        store = {
            old_uri: MemoryFileUtils.write(old_file),
            duplicate_uri: MemoryFileUtils.write(duplicate_file),
            profile_uri: MemoryFileUtils.write(profile_file),
        }
        mock_viking_fs = MagicMock()

        async def read_file(uri, **kwargs):
            if uri not in store:
                raise NotFoundError(uri, "file")
            return store[uri]

        async def write_file(uri, content, **kwargs):
            store[uri] = content

        mock_viking_fs.read_file = AsyncMock(side_effect=read_file)
        mock_viking_fs.write_file = AsyncMock(side_effect=write_file)
        updater = MemoryUpdater(registry=MagicMock())
        updater._get_viking_fs = MagicMock(return_value=mock_viking_fs)
        # Bypass the real upsert path: simulate _apply_upsert copying old.md's
        # (empty) links to new.md, which is what the production code does for
        # implicit rename targets before _inherit_deleted_link_relations runs.
        updater._apply_upsert = AsyncMock(
            side_effect=lambda *args, **kwargs: store.__setitem__(
                new_uri,
                MemoryFileUtils.write(
                    MemoryFile(
                        uri=new_uri,
                        memory_type="entities",
                        content="primary+alt",
                        extra_fields={"category": "person", "name": "new"},
                    )
                ),
            )
        )
        updater._apply_delete = AsyncMock()
        updater._validate_uri_migrations = AsyncMock(return_value=[])
        updater._sync_resource_refs_for_result = AsyncMock()
        updater._vectorize_memories = AsyncMock()
        updater._submit_directory_changes = AsyncMock()

        operations = ResolvedOperations(
            upsert_operations=[
                ResolvedOperation(
                    old_memory_file_content=old_file,
                    memory_fields={"category": "person", "name": "new"},
                    memory_type="entities",
                    uris=[new_uri],
                )
            ],
            delete_file_contents=[duplicate_file],
            delete_replacements={duplicate_uri: new_uri},
            errors=[],
        )

        result = await updater.apply_operations(operations, MagicMock())

        # The duplicate's link must land on the renamed target.
        new_file = MemoryFileUtils.read(store[new_uri], uri=new_uri)
        assert any(
            link.get("from_uri") == new_uri and link.get("to_uri") == profile_uri
            for link in new_file.links
        ), new_file.links
        # And profile.md's backlink must be rewritten to come from `new.md`.
        profile_after = MemoryFileUtils.read(store[profile_uri], uri=profile_uri)
        assert any(
            link.get("from_uri") == new_uri and link.get("to_uri") == profile_uri
            for link in profile_after.backlinks
        ), profile_after.backlinks
        assert set(result.deleted_uris) >= {duplicate_uri, old_uri}
        assert result.errors == []

    @pytest.mark.asyncio
    async def test_apply_operations_keeps_source_when_explicit_replacement_is_missing(self):
        source_uri = "viking://user/u/memories/entities/person/阿珍.md"
        target_uri = "viking://user/u/memories/entities/person/陈静娴.md"
        source_file = MemoryFile(uri=source_uri, memory_type="entities", content="source")
        mock_viking_fs = MagicMock()
        mock_viking_fs.read_file = AsyncMock(side_effect=NotFoundError(target_uri, "file"))
        updater = MemoryUpdater(registry=MagicMock())
        updater._get_viking_fs = MagicMock(return_value=mock_viking_fs)
        updater._apply_delete = AsyncMock()
        updater._sync_resource_refs_for_result = AsyncMock()
        updater._vectorize_memories = AsyncMock()
        updater._submit_directory_changes = AsyncMock()
        operations = ResolvedOperations(
            upsert_operations=[],
            delete_file_contents=[source_file],
            delete_replacements={source_uri: target_uri},
            errors=[],
        )

        result = await updater.apply_operations(operations, MagicMock())

        assert result.deleted_uris == []
        assert len(result.errors) == 1
        assert result.errors[0][0] == source_uri
        updater._apply_delete.assert_not_awaited()

    @pytest.mark.asyncio
    async def test_apply_operations_rejects_replacement_cycle(self):
        first_uri = "viking://user/u/memories/entities/person/first.md"
        second_uri = "viking://user/u/memories/entities/person/second.md"
        first = MemoryFile(uri=first_uri, memory_type="entities", content="first")
        second = MemoryFile(uri=second_uri, memory_type="entities", content="second")
        mock_viking_fs = MagicMock()
        updater = MemoryUpdater(registry=MagicMock())
        updater._get_viking_fs = MagicMock(return_value=mock_viking_fs)
        updater._apply_delete = AsyncMock()
        updater._sync_resource_refs_for_result = AsyncMock()
        updater._vectorize_memories = AsyncMock()
        updater._submit_directory_changes = AsyncMock()
        operations = ResolvedOperations(
            upsert_operations=[],
            delete_file_contents=[first, second],
            delete_replacements={first_uri: second_uri, second_uri: first_uri},
            errors=[],
        )

        result = await updater.apply_operations(operations, MagicMock())

        assert result.deleted_uris == []
        assert len(result.errors) == 2
        assert all(isinstance(error, ConflictError) for _uri, error in result.errors)
        mock_viking_fs.read_file.assert_not_called()
        updater._apply_delete.assert_not_awaited()

    @pytest.mark.asyncio
    async def test_apply_operations_rejects_case_only_explicit_replacement(self):
        # 1. Ordinary case-only explicit replacement without directory merge is rejected.
        source_uri = "viking://user/u/memories/entities/person/Alice.md"
        target_uri = "viking://user/u/memories/entities/person/alice.md"
        source = MemoryFile(uri=source_uri, memory_type="entities", content="source")
        target = MemoryFile(uri=target_uri, memory_type="entities", content="target")
        updater = MemoryUpdater(registry=MagicMock())
        updater._get_viking_fs = MagicMock(return_value=MagicMock())
        updater._apply_upsert = AsyncMock()
        updater._apply_delete = AsyncMock()
        updater._sync_resource_refs_for_result = AsyncMock()
        updater._vectorize_memories = AsyncMock()
        updater._submit_directory_changes = AsyncMock()
        operations = ResolvedOperations(
            upsert_operations=[
                ResolvedOperation(
                    old_memory_file_content=target,
                    memory_fields={"content": "merged"},
                    memory_type="entities",
                    uris=[target_uri],
                )
            ],
            delete_file_contents=[source],
            delete_replacements={source_uri: target_uri},
            errors=[],
        )

        result = await updater.apply_operations(operations, MagicMock())

        assert result.deleted_uris == []
        assert any("Case-only" in str(error) for _uri, error in result.errors)
        updater._apply_delete.assert_not_awaited()

        # 2. Case-only directory merge retains a verified superset target without rewriting.
        src, dst = self._case_only_cards("entities")
        dst = dst.model_copy(update={"content": f"{dst.content}\nAdditional fact."})
        updater, ops, ctx, fs, files = self._case_only_writer(src, dst)
        target_before = files[dst.uri]
        keep_res = await updater.apply_operations(ops, ctx)
        assert keep_res.errors == [] and keep_res.deleted_uris == [src.uri]
        assert files == {dst.uri: target_before}
        fs.write_file.assert_not_awaited()

        # 3. Failed destination StrPatch keeps source; matching patch edits target then deletes source.
        for patch_matches in (False, True):
            src, dst = self._case_only_cards("entities")
            src = src.model_copy(update={"content": "A distinct fact."})
            updater, ops, ctx, fs, files = self._case_only_writer(src, dst)
            before = files.copy()
            merged_content = f"{dst.content}\n{src.content}"
            ops.upsert_operations = [
                ResolvedOperation(
                    old_memory_file_content=dst,
                    memory_type="entities",
                    uris=[dst.uri],
                    memory_fields={
                        "content": StrPatch(
                            blocks=[
                                SearchReplaceBlock(
                                    search=dst.content if patch_matches else "Missing text.",
                                    replace=merged_content,
                                )
                            ]
                        )
                    },
                )
            ]
            patch_res = await updater.apply_operations(ops, ctx)
            if patch_matches:
                assert patch_res.errors == [] and patch_res.edited_uris == [dst.uri]
                assert patch_res.deleted_uris == [src.uri] and set(files) == {dst.uri}
                assert MemoryFileUtils.read(files[dst.uri], uri=dst.uri).content == merged_content
            else:
                assert patch_res.edited_uris == [] and patch_res.deleted_uris == []
                assert {uri for uri, _ in patch_res.errors} == {src.uri, dst.uri}
                assert files == before and fs.rm.await_count == 0 and fs.write_file.await_count == 0

        # 4. Unverified guards (aliasing, missing lease/snapshot, schema field drift) skip
        # deletion cleanly without error, and stale target still lets ordinary writes commit.
        expected_skip = [(src.uri, MemoryOperationSkipCode.DIRECTORY_REPLACEMENT_UNVERIFIED)]
        for aliases, lease, drop_snapshot in (
            (True, True, False),
            (False, False, False),
            (False, True, True),
        ):
            src, dst = self._case_only_cards("entities")
            updater, ops, ctx, fs, files = self._case_only_writer(
                src, dst, aliases=aliases, lease=lease
            )
            if drop_snapshot:
                ops.directory_merges[0]._replacement_targets.clear()
            before = files.copy()
            guard_res = await updater.apply_operations(ops, ctx)
            assert guard_res.deleted_uris == [] and guard_res.errors == []
            assert [(s.uri, s.reason_code) for s in guard_res.skipped_operations] == expected_skip
            assert files == before and fs.rm.await_count == 0

        src, dst = self._case_only_cards("entities")
        src.extra_fields["source_reference"] = "original"
        updater, ops, ctx, fs, files = self._case_only_writer(src, dst)
        updater._registry.get("entities").fields.append(
            MemoryField(name="source_reference", field_type=FieldType.STRING)
        )
        files[src.uri] = MemoryFileUtils.write(
            src.model_copy(update={"extra_fields": {**src.extra_fields, "source_reference": "new"}})
        )
        ops.upsert_operations = [
            ResolvedOperation(
                old_memory_file_content=dst,
                memory_type="entities",
                uris=[dst.uri],
                memory_fields={"content": "Combined facts."},
            )
        ]
        drift_before = files.copy()
        drift_res = await updater.apply_operations(ops, ctx)
        assert drift_res.deleted_uris == [] and drift_res.errors == []
        assert [(s.uri, s.reason_code) for s in drift_res.skipped_operations] == expected_skip
        assert files == drift_before and fs.rm.await_count == 0

        src, dst = self._case_only_cards("preferences")
        dst = dst.model_copy(update={"content": f"{src.content}\nAdditional fact."})
        updater, ops, ctx, _, files = self._case_only_writer(src, dst)
        files[dst.uri] = MemoryFileUtils.write(dst.model_copy(update={"content": "Newer target."}))
        dir_snapshot = files.copy()
        root = "viking://user/u/memories/preferences/bob"
        new_uri, existing_uri = f"{root}/planning.md", f"{root}/review.md"
        existing = MemoryFile(
            uri=existing_uri,
            memory_type="preferences",
            content="Existing.",
            extra_fields={"user": "bob", "topic": "review"},
        )
        files[existing_uri] = MemoryFileUtils.write(existing)
        ops.upsert_operations = [
            ResolvedOperation(
                memory_type="preferences",
                uris=[new_uri],
                memory_fields={"user": "bob", "topic": "planning", "content": "New fact."},
            ),
            ResolvedOperation(
                old_memory_file_content=existing,
                memory_type="preferences",
                uris=[existing_uri],
                memory_fields={"content": "Updated fact."},
            ),
        ]
        batch_res = await updater.apply_operations(ops, ctx)
        assert batch_res.errors == [] and batch_res.deleted_uris == []
        assert [(s.uri, s.reason_code) for s in batch_res.skipped_operations] == [
            (src.uri, MemoryOperationSkipCode.DIRECTORY_REPLACEMENT_UNVERIFIED)
        ]
        assert {u: files[u] for u in dir_snapshot} == dir_snapshot
        assert new_uri in batch_res.written_uris and existing_uri in batch_res.edited_uris
        assert MemoryFileUtils.read(files[new_uri], uri=new_uri).content == "New fact."
        assert (
            MemoryFileUtils.read(files[existing_uri], uri=existing_uri).content == "Updated fact."
        )

    @pytest.mark.asyncio
    async def test_apply_operations_keeps_source_when_link_migration_fails(self):
        source_uri = "viking://user/u/memories/entities/person/阿珍.md"
        target_uri = "viking://user/u/memories/entities/person/陈静娴.md"
        source_file = MemoryFile(uri=source_uri, memory_type="entities", content="source")
        mock_viking_fs = MagicMock()
        mock_viking_fs.read_file = AsyncMock(side_effect=NotFoundError(target_uri, "file"))
        updater = MemoryUpdater(registry=MagicMock())
        updater._get_viking_fs = MagicMock(return_value=mock_viking_fs)
        updater._apply_upsert = AsyncMock()
        updater._inherit_deleted_link_relations = AsyncMock(return_value=False)
        updater._apply_delete = AsyncMock()
        updater._sync_resource_refs_for_result = AsyncMock()
        updater._vectorize_memories = AsyncMock()
        updater._submit_directory_changes = AsyncMock()
        operations = ResolvedOperations(
            upsert_operations=[
                ResolvedOperation(
                    old_memory_file_content=source_file,
                    memory_fields={"name": "陈静娴"},
                    memory_type="entities",
                    uris=[target_uri],
                )
            ],
            delete_file_contents=[],
            errors=[],
        )

        result = await updater.apply_operations(operations, MagicMock())

        assert result.deleted_uris == []
        assert any(uri == source_uri for uri, _error in result.errors)
        updater._apply_delete.assert_not_awaited()

    @pytest.mark.asyncio
    async def test_apply_operations_routes_backlinks_to_matching_uri_only(self):
        caroline_uri = (
            "viking://user/Caroline/memories/events/2023/05/08/career_education_planning.md"
        )
        melanie_uri = (
            "viking://user/Melanie/memories/events/2023/05/08/career_education_planning.md"
        )
        profile_uri = "viking://user/Caroline/memories/profile.md"

        schema = MemoryTypeSchema(
            memory_type="events",
            description="event memory",
            directory="viking://user/{{ user_space }}/memories/events/{{ year }}/{{ month }}/{{ day }}",
            filename_template="{{ event_name }}.md",
            fields=[],
            overview_template="overview",
        )
        registry = MagicMock()
        registry.get.return_value = schema

        store = {
            profile_uri: MemoryFileUtils.write(
                MemoryFile(uri=profile_uri, memory_type="profile", content="Caroline's profile")
            )
        }
        mock_viking_fs = MagicMock()

        async def mock_read_file(uri, **kwargs):
            return store.get(uri)

        async def mock_write_file(uri, content, **kwargs):
            store[uri] = content

        mock_viking_fs.read_file = mock_read_file
        mock_viking_fs.write_file = mock_write_file

        updater = MemoryUpdater(registry=registry)
        updater._get_viking_fs = MagicMock(return_value=mock_viking_fs)
        updater._vectorize_memories = AsyncMock()
        updater._submit_directory_changes = AsyncMock()

        operations = ResolvedOperations(
            upsert_operations=[
                ResolvedOperation(
                    memory_fields={
                        "event_name": "career_education_planning",
                        "content": "Career planning conversation",
                    },
                    memory_type="events",
                    uris=[caroline_uri, melanie_uri],
                    page_id=101,
                )
            ],
            delete_file_contents=[],
            errors=[],
            resolved_links=[
                StoredLink(
                    from_uri=profile_uri,
                    to_uri=caroline_uri,
                    match_text="career",
                    description="Caroline's profile references her career plans",
                ),
                StoredLink(
                    from_uri="viking://user/Melanie/memories/cases/missing.md", to_uri=melanie_uri
                ),
            ],
        )

        ctx = RequestContext(user=UserIdentifier("acme", "alice"), role=Role.USER)

        result = await updater.apply_operations(operations=operations, ctx=ctx)

        caroline = parse_memory_file_with_fields(store[caroline_uri])
        melanie = parse_memory_file_with_fields(store[melanie_uri])

        assert [link["to_uri"] for link in caroline["backlinks"]] == [caroline_uri]
        assert melanie.get("backlinks", []) == []
        assert result.errors == []

    @pytest.mark.asyncio
    async def test_apply_operations_does_not_write_backlinks_to_resource_targets(self):
        memory_uri = "viking://user/alice/memories/entities/wang.md"
        resource_uri = "viking://resources/id_card.pdf"

        schema = MemoryTypeSchema(
            memory_type="entities",
            description="entity memory",
            directory="viking://user/{{ user_space }}/memories/entities",
            filename_template="{{ name }}.md",
            fields=[],
            overview_template="overview",
        )
        registry = MagicMock()
        registry.get.return_value = schema

        store = {}
        mock_viking_fs = MagicMock()

        async def mock_read_file(uri, **kwargs):
            if uri == resource_uri:
                raise AssertionError("resource target should not be read as a memory file")
            return store.get(uri)

        async def mock_write_file(uri, content, **kwargs):
            if uri == resource_uri:
                raise AssertionError("resource target should not be written as a memory file")
            store[uri] = content

        mock_viking_fs.read_file = mock_read_file
        mock_viking_fs.write_file = mock_write_file

        updater = MemoryUpdater(registry=registry)
        updater._get_viking_fs = MagicMock(return_value=mock_viking_fs)
        updater._vectorize_memories = AsyncMock()
        updater._submit_directory_changes = AsyncMock()

        operations = ResolvedOperations(
            upsert_operations=[
                ResolvedOperation(
                    memory_fields={
                        "name": "王大锤",
                        "content": "王大锤的身份证资料见资源。",
                    },
                    memory_type="entities",
                    uris=[memory_uri],
                    page_id=100,
                )
            ],
            delete_file_contents=[],
            errors=[],
            resolved_links=[
                StoredLink(
                    from_uri=memory_uri,
                    to_uri=resource_uri,
                    link_type="references_resource",
                    match_text="资源",
                )
            ],
        )

        ctx = RequestContext(user=UserIdentifier("acme", "alice"), role=Role.USER)

        await updater.apply_operations(operations=operations, ctx=ctx)

        memory = parse_memory_file_with_fields(store[memory_uri])
        assert memory["links"][0]["to_uri"] == resource_uri
        assert resource_uri not in store

    @pytest.mark.asyncio
    async def test_apply_operations_syncs_markdown_resource_refs_before_vectorize(self):
        memory_uri = "viking://user/alice/memories/entities/fuji.md"
        resource_uri = "viking://resources/images/2026/06/11/fuji_jpeg"

        schema = MemoryTypeSchema(
            memory_type="entities",
            description="entity memory",
            directory="viking://user/{{ user_space }}/memories/entities",
            filename_template="{{ name }}.md",
            fields=[],
            overview_template="overview",
        )
        registry = MagicMock()
        registry.get.return_value = schema

        store = {}
        mock_viking_fs = MagicMock()

        async def mock_read_file(uri, **kwargs):
            return store.get(uri)

        async def mock_write_file(uri, content, **kwargs):
            store[uri] = content

        async def assert_vectorized_after_resource_ref_sync(*args, **kwargs):
            mf = MemoryFileUtils.read(store[memory_uri], uri=memory_uri)
            assert mf.extra_fields["resource_refs"][0]["source"] == "session.commit"

        mock_viking_fs.read_file = mock_read_file
        mock_viking_fs.write_file = mock_write_file

        updater = MemoryUpdater(registry=registry)
        updater._get_viking_fs = MagicMock(return_value=mock_viking_fs)
        updater._vectorize_memories = AsyncMock(
            side_effect=assert_vectorized_after_resource_ref_sync
        )
        updater._submit_directory_changes = AsyncMock()

        operations = ResolvedOperations(
            upsert_operations=[
                ResolvedOperation(
                    memory_fields={
                        "name": "不二周助",
                        "content": f"用户保存了一张[不二周助]({resource_uri})的照片",
                    },
                    memory_type="entities",
                    uris=[memory_uri],
                    page_id=100,
                )
            ],
            delete_file_contents=[],
            errors=[],
        )
        ctx = RequestContext(user=UserIdentifier("acme", "alice"), role=Role.USER)

        await updater.apply_operations(operations=operations, ctx=ctx)

        mf = MemoryFileUtils.read(store[memory_uri], uri=memory_uri)
        assert mf.content == f"用户保存了一张[不二周助]({resource_uri})的照片"
        assert mf.links == []
        assert mf.extra_fields["resource_refs"] == [
            {
                "resource_uri": resource_uri,
                "source": "session.commit",
                "created_at": mf.extra_fields["resource_refs"][0]["created_at"],
                "match_text": "不二周助",
            }
        ]

    @pytest.mark.asyncio
    async def test_apply_operations_linkifies_bare_resource_uri(self):
        memory_uri = "viking://user/alice/memories/entities/fuji.md"
        resource_uri = "viking://resources/images/2026/06/11/fuji_jpeg"

        schema = MemoryTypeSchema(
            memory_type="entities",
            description="entity memory",
            directory="viking://user/{{ user_space }}/memories/entities",
            filename_template="{{ name }}.md",
            fields=[],
            overview_template="overview",
        )
        registry = MagicMock()
        registry.get.return_value = schema

        store = {}
        mock_viking_fs = MagicMock()

        async def mock_read_file(uri, **kwargs):
            return store.get(uri)

        async def mock_write_file(uri, content, **kwargs):
            store[uri] = content

        mock_viking_fs.read_file = mock_read_file
        mock_viking_fs.write_file = mock_write_file

        updater = MemoryUpdater(registry=registry)
        updater._get_viking_fs = MagicMock(return_value=mock_viking_fs)
        updater._vectorize_memories = AsyncMock()
        updater._submit_directory_changes = AsyncMock()

        operations = ResolvedOperations(
            upsert_operations=[
                ResolvedOperation(
                    memory_fields={
                        "name": "不二周助",
                        "content": f"今天是清明节。用户保存了一张不二周助的照片 {resource_uri}",
                    },
                    memory_type="entities",
                    uris=[memory_uri],
                    page_id=100,
                )
            ],
            delete_file_contents=[],
            errors=[],
        )
        ctx = RequestContext(user=UserIdentifier("acme", "alice"), role=Role.USER)

        await updater.apply_operations(operations=operations, ctx=ctx)

        mf = MemoryFileUtils.read(store[memory_uri], uri=memory_uri)
        assert mf.content == f"今天是清明节。[用户保存了一张不二周助的照片]({resource_uri})"
        assert mf.extra_fields["resource_refs"][0]["resource_uri"] == resource_uri
        assert mf.extra_fields["resource_refs"][0]["source"] == "session.commit"
        assert mf.extra_fields["resource_refs"][0]["match_text"] == "用户保存了一张不二周助的照片"


# The TestApplyWriteWithContentInFields tests are outdated because WriteOp no longer exists
# The _apply_write method now accepts any flat model (dict or Pydantic model) that
# can be converted with flat_model_to_dict(). Since the main issue we're fixing is
# the StrPatch handling in _apply_edit, we'll keep the focus on that.


class TestApplyEditWithSearchReplacePatch:
    """Tests for _apply_edit with SEARCH/REPLACE patches."""

    def _make_updater_with_registry(self):
        content_field = MemoryField(
            name="content",
            field_type=FieldType.STRING,
            merge_op=MergeOp.PATCH,
        )
        schema = MemoryTypeSchema(
            memory_type="test",
            description="test",
            fields=[content_field],
        )
        registry = MemoryTypeRegistry()
        registry.register(schema)
        return MemoryUpdater(registry=registry)

    @pytest.mark.parametrize(
        "fields",
        [
            {"content": StrPatch(blocks=[SearchReplaceBlock(search="Only line", replace="")])},
            {"content": " \t\n"},
            {},
            {"content": StrPatch(blocks=[SearchReplaceBlock(search="missing", replace="")])},
            {"content": {"blocks": [{"search": "", "replace": "Moved"}]}},
            {"content": ""},
            {
                "content": StrPatch(
                    blocks=[
                        SearchReplaceBlock(search="Only line", replace="Updated line"),
                        SearchReplaceBlock(search="missing", replace="Moved"),
                    ]
                )
            },
        ],
        ids=[
            "remove-last-line",
            "whitespace",
            "omitted",
            "failed-merge",
            "empty-search",
            "empty",
            "partial",
        ],
    )
    @pytest.mark.asyncio
    async def test_invalid_body_blocks_write_and_replacement_delete(self, fields):
        updater = self._make_updater_with_registry()
        target = "viking://user/u/memories/test/target.md"
        source = MemoryFile(uri="viking://user/u/memories/test/source.md", content="Source")
        unrelated = MemoryFile(uri="viking://user/u/memories/test/unrelated.md", content="Delete")
        fs = MagicMock()
        fs.read_file = AsyncMock(return_value="Only line")
        fs.write_file = AsyncMock()
        fs.rm = AsyncMock()
        updater._viking_fs = fs
        updater._submit_directory_changes = AsyncMock()
        operations = ResolvedOperations(
            upsert_operations=[
                ResolvedOperation(memory_type="test", uris=[target], memory_fields=fields)
            ],
            delete_file_contents=[source, unrelated],
            delete_replacements={source.uri: target},
            errors=[],
        )

        result = await updater.apply_operations(operations, MagicMock())

        errors = dict(result.errors)
        assert target in errors
        assert "replacement write failed" in str(errors[source.uri])
        fs.write_file.assert_not_awaited()
        assert result.deleted_uris == [unrelated.uri]
        fs.rm.assert_awaited_once()
        assert fs.rm.await_args.args[0] == unrelated.uri

    @pytest.mark.asyncio
    async def test_invalid_deletion_is_not_reported_as_success(self):
        updater = self._make_updater_with_registry()
        target = "viking://user/u/memories/test/card.md"
        fs = MagicMock()
        fs.read_file = AsyncMock(return_value="Stable note\nProject B")
        fs.write_file = AsyncMock()
        updater._viking_fs = fs
        updater._submit_directory_changes = AsyncMock()
        op = ResolvedOperation(
            memory_type="test",
            uris=[target],
            memory_fields={"content": {"blocks": [{"delete": "Project A"}]}},
        )
        result = await updater.apply_operations(
            ResolvedOperations(upsert_operations=[op], delete_file_contents=[], errors=[]),
            MagicMock(),
        )
        assert target in dict(result.errors)
        assert not result.written_uris and not result.edited_uris
        fs.write_file.assert_not_awaited()

    @pytest.mark.asyncio
    async def test_partial_split_keeps_source_when_one_content_merge_fails(self):
        updater = self._make_updater_with_registry()
        root = "viking://user/u/memories/test/"
        source = MemoryFile(uri=root + "source.md", content="Source")
        first, second = root + "one.md", root + "two.md"
        fs = MagicMock()
        fs.read_file = AsyncMock(return_value="Existing")
        fs.write_file = AsyncMock()
        fs.rm = AsyncMock()
        updater._viking_fs = fs
        updater._submit_directory_changes = AsyncMock()
        bad_patch = StrPatch(blocks=[SearchReplaceBlock(search="missing", replace="Updated")])
        operations = ResolvedOperations(
            upsert_operations=[
                ResolvedOperation(memory_type="test", uris=[uri], memory_fields={"content": value})
                for uri, value in [(first, bad_patch), (second, "Updated")]
            ],
            delete_file_contents=[source],
            resolved_links=[
                StoredLink(from_uri=uri, to_uri=source.uri, link_type="derived_from")
                for uri in (first, second)
            ],
            errors=[],
        )

        result = await updater.apply_operations(operations, MagicMock())

        assert result.written_uris == [second]
        assert set(dict(result.errors)) == {first, source.uri}
        fs.rm.assert_not_awaited()

    @pytest.mark.asyncio
    async def test_templated_body_can_be_updated_without_content(self):
        updater = self._make_updater_with_registry()
        updater._registry.get("test").content_template = "{{ title }}"
        fs = MagicMock()
        fs.read_file = AsyncMock(return_value="Old title")
        fs.write_file = AsyncMock()
        updater._viking_fs = fs
        op = ResolvedOperation(
            memory_type="test",
            uris=["viking://user/u/memories/test/note.md"],
            memory_fields={"title": "New title"},
        )

        await updater._apply_upsert(op, MagicMock())

        assert MemoryFileUtils.read(fs.write_file.await_args.args[1]).content == "New title"

    @pytest.mark.asyncio
    async def test_apply_upsert_persists_last_update_trace_id(self):
        updater = self._make_updater_with_registry()
        mock_viking_fs = MagicMock()
        mock_viking_fs.read_file = AsyncMock(side_effect=FileNotFoundError("missing"))
        written_content = None

        async def mock_write_file(uri, content, **kwargs):
            nonlocal written_content
            written_content = content

        mock_viking_fs.write_file = mock_write_file
        updater._get_viking_fs = MagicMock(return_value=mock_viking_fs)

        op = ResolvedOperation(
            memory_fields={"content": "Line 1"},
            memory_type="test",
            uris=["viking://test/test.md"],
            source=MemoryOperationSource(extraction_id="extract_1", trace_id="trace_1"),
        )
        await updater._apply_upsert(op, MagicMock())

        assert written_content is not None
        result = MemoryFileUtils.read(written_content)
        assert result.extra_fields["source_extraction_id"] == "extract_1"
        assert result.extra_fields["last_update_trace_id"] == "trace_1"
        assert result.memory_type == "test"

    @pytest.mark.asyncio
    async def test_apply_edit_with_str_patch_instance(self):
        """Test _apply_edit with StrPatch instance."""
        updater = self._make_updater_with_registry()

        # Original content
        original_content = """Line 1
Line 2
Line 3
Line 4"""
        original_mf = MemoryFile(content=original_content, extra_fields={"name": "test"})
        original_full_content = MemoryFileUtils.write(original_mf)

        # Mock VikingFS
        mock_viking_fs = MagicMock()
        mock_viking_fs.read_file = AsyncMock(return_value=original_full_content)
        written_content = None

        async def mock_write_file(uri, content, **kwargs):
            nonlocal written_content
            written_content = content

        mock_viking_fs.write_file = mock_write_file
        updater._get_viking_fs = MagicMock(return_value=mock_viking_fs)

        # Create StrPatch
        patch = StrPatch(
            blocks=[
                SearchReplaceBlock(
                    search="Line 2\nLine 3",
                    replace="Line 2 modified\nLine 3 modified",
                )
            ]
        )

        # Mock request context
        mock_ctx = MagicMock()

        # Apply edit
        op = ResolvedOperation(
            memory_fields={"content": patch},
            memory_type="test",
            uris=["viking://test/test.md"],
        )
        await updater._apply_upsert(op, mock_ctx)

        # Verify
        assert written_content is not None
        result = MemoryFileUtils.read(written_content)
        assert "Line 1" in result.content
        assert "Line 2 modified" in result.content
        assert "Line 3 modified" in result.content
        assert "Line 4" in result.content

    @pytest.mark.asyncio
    async def test_apply_edit_with_str_patch_dict(self):
        """Test _apply_edit with StrPatch in dict form (from JSON parsing)."""
        updater = self._make_updater_with_registry()

        # Original content
        original_content = """Hello world
This is a test
Goodbye"""
        original_mf = MemoryFile(content=original_content, extra_fields={"name": "test"})
        original_full_content = MemoryFileUtils.write(original_mf)

        # Mock VikingFS
        mock_viking_fs = MagicMock()
        mock_viking_fs.read_file = AsyncMock(return_value=original_full_content)
        written_content = None

        async def mock_write_file(uri, content, **kwargs):
            nonlocal written_content
            written_content = content

        mock_viking_fs.write_file = mock_write_file
        updater._get_viking_fs = MagicMock(return_value=mock_viking_fs)

        # StrPatch as dict (this is what JSON parsing gives us)
        patch_dict = {"blocks": [{"search": "This is a test", "replace": "This has been modified"}]}

        # Mock request context
        mock_ctx = MagicMock()

        # Apply edit
        op = ResolvedOperation(
            memory_fields={"content": patch_dict},
            memory_type="test",
            uris=["viking://test/test.md"],
        )
        await updater._apply_upsert(op, mock_ctx)

        # Verify
        assert written_content is not None
        result = MemoryFileUtils.read(written_content)
        assert "Hello world" in result.content
        assert "This has been modified" in result.content
        assert "Goodbye" in result.content

    @pytest.mark.asyncio
    async def test_apply_edit_with_stripped_search_content_against_linked_storage(self):
        """Patch content should match the stripped read-tool view, not raw markdown links."""
        updater = self._make_updater_with_registry()

        uri = "viking://test/test.md"
        original_full_content = (
            "# [John](entities/fitness/beginner-yoga.md)\n"
            "- [爱好](entities/hobbies/reading.md)：游戏开发、音乐演奏、公益活动\n\n"
            "<!-- MEMORY_FIELDS\n"
            '{"memory_type": "test", "name": "test", "links": ['
            '{"from_uri": "viking://test/test.md", "to_uri": "viking://test/entities/fitness/beginner-yoga.md", "match_text": "John"}, '
            '{"from_uri": "viking://test/test.md", "to_uri": "viking://test/entities/hobbies/reading.md", "match_text": "爱好"}'
            "]}\n"
            "-->"
        )

        mock_viking_fs = MagicMock()
        mock_viking_fs.read_file = AsyncMock(return_value=original_full_content)
        written_content = None

        async def mock_write_file(uri, content, **kwargs):
            nonlocal written_content
            written_content = content

        mock_viking_fs.write_file = mock_write_file
        updater._get_viking_fs = MagicMock(return_value=mock_viking_fs)

        patch = StrPatch(
            blocks=[
                SearchReplaceBlock(
                    search="# John\n- 爱好：游戏开发、音乐演奏、公益活动",
                    replace="# John\n- 爱好：游戏开发、音乐演奏、公益活动\n- 近期动态：加入志愿者队伍",
                )
            ]
        )

        mock_ctx = MagicMock()
        op = ResolvedOperation(
            memory_fields={"content": patch},
            memory_type="test",
            uris=[uri],
        )

        await updater._apply_upsert(op, mock_ctx)

        assert written_content is not None
        result = MemoryFileUtils.read(written_content)
        assert "近期动态：加入志愿者队伍" in result.plain_content()


class TestConsecutivePatchesSameURI:
    """Regression test: consecutive patches to the same URI in one batch
    must see each other's changes (write-before-read)."""

    @pytest.mark.asyncio
    async def test_two_upserts_same_uri_second_sees_first_write(self):
        """Two _apply_upsert calls on the same URI.

        The second upsert must read the content written by the first from disk,
        not the stale old_memory_file_content from before the batch started.
        """
        uri = "viking://user/test/memories/notes.md"
        memory_type = "notes"

        content_field = MemoryField(
            name="content",
            field_type=FieldType.STRING,
            merge_op=MergeOp.PATCH,
        )
        schema = MemoryTypeSchema(
            memory_type=memory_type,
            description="notes",
            fields=[content_field],
        )
        registry = MemoryTypeRegistry()
        registry.register(schema)

        # In-memory VikingFS store
        store: dict[str, str] = {}
        mock_viking_fs = MagicMock()

        async def mock_read_file(uri, **kwargs):
            return store.get(uri)

        async def mock_write_file(uri, content, **kwargs):
            store[uri] = content

        mock_viking_fs.read_file = mock_read_file
        mock_viking_fs.write_file = mock_write_file

        updater = MemoryUpdater(registry=registry)
        updater._get_viking_fs = MagicMock(return_value=mock_viking_fs)

        mock_ctx = MagicMock()

        # First upsert: write "Step A" (no prior content on disk)
        op1 = ResolvedOperation(
            old_memory_file_content=None,
            memory_fields={"content": "Step A"},
            memory_type=memory_type,
            uris=[uri],
        )
        await updater._apply_upsert(op1, mock_ctx)

        # Second upsert: overwrite with "Step B"
        # old_memory_file_content is still None (stale from before the batch),
        # but _apply_upsert reads from disk first, so it sees "Step A"
        op2 = ResolvedOperation(
            old_memory_file_content=None,
            memory_fields={"content": "Step B"},
            memory_type=memory_type,
            uris=[uri],
        )
        await updater._apply_upsert(op2, mock_ctx)

        # Final content on disk should be "Step B" (the second write)
        final_content = store[uri]
        parsed = parse_memory_file_with_fields(final_content)
        assert parsed["content"] == "Step B"
        assert parsed["version"] == 2
        assert parsed["memory_type"] == memory_type

    @pytest.mark.asyncio
    async def test_apply_upsert_strips_user_id_and_sets_version(self):
        memory_type = "notes"
        uri = "viking://user/alice/memories/notes.md"
        schema = MemoryTypeSchema(
            memory_type=memory_type,
            description="notes",
            fields=[
                MemoryField(
                    name="content",
                    field_type=FieldType.STRING,
                    merge_op=MergeOp.PATCH,
                ),
            ],
        )
        registry = MemoryTypeRegistry()
        registry.register(schema)

        store: dict[str, str] = {}
        mock_viking_fs = MagicMock()

        async def mock_read_file(uri, **kwargs):
            return store.get(uri)

        async def mock_write_file(uri, content, **kwargs):
            store[uri] = content

        mock_viking_fs.read_file = mock_read_file
        mock_viking_fs.write_file = mock_write_file

        updater = MemoryUpdater(registry=registry)
        updater._get_viking_fs = MagicMock(return_value=mock_viking_fs)

        op = ResolvedOperation(
            old_memory_file_content=None,
            memory_fields={
                "content": "Step A",
                "user_id": "alice",
                "user_ids": ["alice", "bob"],
            },
            memory_type=memory_type,
            uris=[uri],
        )
        await updater._apply_upsert(op, MagicMock())

        parsed = parse_memory_file_with_fields(store[uri])
        assert parsed["content"] == "Step A"
        assert parsed["version"] == 1
        assert "user_id" not in parsed
        assert "user_ids" not in parsed

    @pytest.mark.asyncio
    async def test_apply_upsert_skips_failed_field_and_keeps_other_fields(self, monkeypatch):
        memory_type = "notes"
        uri = "viking://user/test/memories/notes/demo.md"

        schema = MemoryTypeSchema(
            memory_type=memory_type,
            description="notes",
            fields=[
                MemoryField(name="title", field_type=FieldType.STRING, merge_op=MergeOp.REPLACE),
                MemoryField(name="content", field_type=FieldType.STRING, merge_op=MergeOp.PATCH),
            ],
        )
        registry = MemoryTypeRegistry()
        registry.register(schema)

        store: dict[str, str] = {}
        mock_viking_fs = MagicMock()

        async def mock_read_file(uri, **kwargs):
            return store.get(uri)

        async def mock_write_file(uri, content, **kwargs):
            store[uri] = content

        mock_viking_fs.read_file = mock_read_file
        mock_viking_fs.write_file = mock_write_file

        updater = MemoryUpdater(registry=registry)
        updater._get_viking_fs = MagicMock(return_value=mock_viking_fs)

        patch_op = MagicMock()
        patch_op.apply = AsyncMock(side_effect=ValueError("patch failed"))
        replace_op = MagicMock()
        replace_op.apply = AsyncMock(return_value="Updated Title")

        def mock_from_field(field):
            if field.name == "content":
                return patch_op
            if field.name == "title":
                return replace_op
            raise AssertionError(f"unexpected field: {field.name}")

        trace_info = MagicMock()
        monkeypatch.setattr(
            "openviking.session.memory.memory_updater.MergeOpFactory.from_field",
            mock_from_field,
        )
        monkeypatch.setattr("openviking.session.memory.memory_updater.tracer.info", trace_info)

        op = ResolvedOperation(
            old_memory_file_content=MemoryFile(
                uri=uri,
                content="Original body",
                extra_fields={"title": "Original Title"},
            ),
            memory_fields={
                "title": "Updated Title",
                "content": StrPatch(blocks=[SearchReplaceBlock(search="old", replace="new")]),
            },
            memory_type=memory_type,
            uris=[uri],
        )

        await updater._apply_upsert(op, MagicMock())

        parsed = parse_memory_file_with_fields(store[uri])
        assert parsed["title"] == "Updated Title"
        assert parsed["content"] == "Original body"
        trace_info.assert_any_call(
            f"[memory_updater] Skipping field update after merge_op failure: uri={uri}, field=content, error=patch failed"
        )

    @pytest.mark.asyncio
    async def test_apply_upsert_preserves_content_and_reports_patch_failure(self, monkeypatch):
        memory_type = "notes"
        uri = "viking://user/test/memories/notes/demo.md"

        schema = MemoryTypeSchema(
            memory_type=memory_type,
            description="notes",
            fields=[
                MemoryField(name="content", field_type=FieldType.STRING, merge_op=MergeOp.PATCH),
            ],
        )
        registry = MemoryTypeRegistry()
        registry.register(schema)

        store: dict[str, str] = {}
        mock_viking_fs = MagicMock()

        async def mock_read_file(uri, **kwargs):
            return store.get(uri)

        async def mock_write_file(uri, content, **kwargs):
            store[uri] = content

        mock_viking_fs.read_file = mock_read_file
        mock_viking_fs.write_file = mock_write_file

        updater = MemoryUpdater(registry=registry)
        updater._get_viking_fs = MagicMock(return_value=mock_viking_fs)

        existing_content = MemoryFileUtils.write(MemoryFile(content="Original body"))
        store[uri] = existing_content

        trace_info = MagicMock()
        monkeypatch.setattr("openviking.session.memory.memory_updater.tracer.info", trace_info)

        op = ResolvedOperation(
            old_memory_file_content=MemoryFile(
                uri=uri,
                content="Original body",
            ),
            memory_fields={
                "content": StrPatch(blocks=[SearchReplaceBlock(search="missing", replace="new")]),
            },
            memory_type=memory_type,
            uris=[uri],
        )

        await updater._apply_upsert(op, MagicMock())

        parsed = parse_memory_file_with_fields(store[uri])
        assert parsed["content"] == "Original body"
        assert any(
            "[memory_updater] Skipping field update after merge_op failure" in call.args[0]
            and f"uri={uri}" in call.args[0]
            and "field=content" in call.args[0]
            for call in trace_info.call_args_list
        )

    @pytest.mark.asyncio
    @pytest.mark.parametrize("read_timeout", [False, True])
    async def test_two_patches_same_uri_second_sees_first_patch(self, read_timeout):
        """Two patches to the same URI: second SEARCH/REPLACE must apply
        against the result of the first, not the original content."""
        uri = "viking://user/test/memories/notes.md"
        memory_type = "notes"

        content_field = MemoryField(
            name="content",
            field_type=FieldType.STRING,
            merge_op=MergeOp.PATCH,
        )
        schema = MemoryTypeSchema(
            memory_type=memory_type,
            description="notes",
            fields=[content_field],
        )
        registry = MemoryTypeRegistry()
        registry.register(schema)

        # In-memory store with initial content
        initial_content = MemoryFileUtils.write(MemoryFile(content="alpha beta gamma"))
        store: dict[str, str] = {uri: initial_content}
        mock_viking_fs = MagicMock()

        async def mock_read_file(uri, **kwargs):
            return store.get(uri)

        async def mock_write_file(uri, content, **kwargs):
            store[uri] = content

        mock_viking_fs.read_file = AsyncMock(side_effect=mock_read_file)
        mock_viking_fs.write_file = AsyncMock(side_effect=mock_write_file)

        updater = MemoryUpdater(registry=registry)
        updater._get_viking_fs = MagicMock(return_value=mock_viking_fs)

        mock_ctx = MagicMock()

        # First patch: "alpha" -> "ALPHA"
        patch1 = StrPatch(blocks=[SearchReplaceBlock(search="alpha", replace="ALPHA")])
        op1 = ResolvedOperation(
            old_memory_file_content=MemoryFile(
                uri=uri,
                content="alpha beta gamma",
            ),
            memory_fields={"content": patch1},
            memory_type=memory_type,
            uris=[uri],
        )
        await updater._apply_upsert(op1, mock_ctx)

        # Second patch: "beta" -> "BETA"
        # old_memory_file_content still has "alpha beta gamma" (stale),
        # but _apply_upsert reads from disk which now has "ALPHA beta gamma"
        patch2 = StrPatch(blocks=[SearchReplaceBlock(search="beta", replace="BETA")])
        if read_timeout:
            mock_viking_fs.read_file.side_effect = [TimeoutError("read timeout"), store[uri]]
        op2 = ResolvedOperation(
            old_memory_file_content=MemoryFile(
                uri=uri,
                content="alpha beta gamma",
            ),
            memory_fields={"content": patch2},
            memory_type=memory_type,
            uris=[uri],
        )
        await updater._apply_upsert(op2, mock_ctx)

        # Final content should have BOTH patches applied
        final_content = store[uri]
        parsed = parse_memory_file_with_fields(final_content)
        assert "ALPHA" in parsed["content"]
        assert "BETA" in parsed["content"]
        assert "gamma" in parsed["content"]
        assert mock_viking_fs.read_file.await_count == 2 + int(read_timeout)
        assert mock_viking_fs.write_file.await_count == 2
