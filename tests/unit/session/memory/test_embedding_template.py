# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0

from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock, patch

import pytest

from openviking.session.memory.dataclass import MemoryFile
from openviking.session.memory.experience_lineage import experience_source_tag
from openviking.session.memory.memory_type_registry import MemoryTypeRegistry
from openviking.session.memory.memory_updater import MemoryUpdater, MemoryUpdateResult
from openviking.session.memory.merge_op import MergeOp
from openviking.session.memory.utils.memory_file_utils import MemoryFileUtils
from openviking.storage.queuefs.embedding_msg_converter import EmbeddingMsgConverter
from openviking.system_assets import builtin_memory_templates_dir
from openviking.utils.ingest_options import IngestOptions


@pytest.mark.asyncio
async def test_reindex_preserves_trajectory_embedding_text(monkeypatch):
    from openviking.server.identity import RequestContext, Role
    from openviking.service.search.reindex import ReindexExecutor, _ReindexCounters
    from openviking_cli.session.user_id import UserIdentifier

    registry = MemoryTypeRegistry(load_schemas=False)
    registry.load_from_yaml(str(builtin_memory_templates_dir() / "trajectories.yaml"))
    monkeypatch.setattr(
        "openviking.session.memory.memory_updater.get_default_registry", lambda: registry
    )
    uri = "viking://user/alice/memories/trajectories/import.md"
    ctx = RequestContext(user=UserIdentifier(account_id="test", user_id="alice"), role=Role.ROOT)
    raw = MemoryFileUtils.write(
        MemoryFile(
            uri=uri,
            memory_type="trajectories",
            content="Task details",
            extra_fields={"trajectory_name": "Import", "retrieval_anchor": "Resume upload"},
        )
    )
    fs = SimpleNamespace(
        exists=AsyncMock(return_value=True),
        read_file=AsyncMock(return_value=raw),
        stat=AsyncMock(return_value={"isDir": False}),
        stat_raw=AsyncMock(return_value={"isDir": False}),
    )
    db = SimpleNamespace(enqueue_embedding_msg=AsyncMock(return_value=True))
    updater = MemoryUpdater(registry=registry, vikingdb=db)
    updater._viking_fs = fs
    result = MemoryUpdateResult()
    result.add_written(uri)
    await updater._vectorize_memories(
        result, ctx, extract_context=None, uri_memory_type_map={uri: "trajectories"}
    )
    db.enqueue_embedding_msg.assert_awaited_once()
    original = db.enqueue_embedding_msg.await_args.args[0].message
    assert original == "Import\n\nResume upload"

    # Rebuild from the same persisted bytes, without reusing the original message.
    db.enqueue_embedding_msg.reset_mock()
    monkeypatch.setattr("openviking.service.search.reindex.get_viking_fs", lambda: fs)
    executor = ReindexExecutor()
    monkeypatch.setattr(executor, "_enqueue_reindex_embedding", db.enqueue_embedding_msg)
    counters = _ReindexCounters()
    await executor._reindex_memory_vectors(uri=uri, counters=counters, ctx=ctx, vector_inventory={})
    assert counters.failed_records == 0, counters.warnings
    db.enqueue_embedding_msg.assert_awaited_once()
    rebuilt = db.enqueue_embedding_msg.await_args.args[0]
    assert rebuilt.context_data["uri"] == uri
    assert rebuilt.message == original


@pytest.mark.parametrize(
    "template",
    [None, "{{ missing_field }}", "{{ extract_context.get_year([]) }}"],
    ids=["unknown-type", "missing-field", "render-failure"],
)
def test_reindex_falls_back_to_plain_memory_body(monkeypatch, template):
    registry = MemoryTypeRegistry(load_schemas=False)
    if template:
        registry.load_from_yaml(str(builtin_memory_templates_dir() / "trajectories.yaml"))
        registry.get("trajectories").embedding_template = template
    monkeypatch.setattr(
        "openviking.session.memory.memory_updater.get_default_registry", lambda: registry
    )
    uri = "viking://user/alice/memories/trajectories/import.md"
    raw = 'Plain body\n\n<!-- MEMORY_FIELDS\n{"version": 1}\n-->'
    assert MemoryUpdater.reindex_embedding_text(MemoryFileUtils.read(raw, uri=uri)) == "Plain body"


class TestEmbeddingTemplateYamlParsing:
    @pytest.fixture(autouse=True)
    def setup(self):
        memory_dir = builtin_memory_templates_dir()
        self.registry = MemoryTypeRegistry(load_schemas=False)
        self.registry.load_from_yaml(str(memory_dir / "events.yaml"))
        self.registry.load_from_yaml(str(memory_dir / "preferences.yaml"))
        self.registry.load_from_yaml(str(memory_dir / "entities.yaml"))
        self.registry.load_from_yaml(str(memory_dir / "trajectories.yaml"))

    def test_events_exposes_embedding_template(self):
        schema = self.registry.get("events")
        assert (
            schema.embedding_template
            == "EventName: {{ event_name }}\nGoal: {{ goal }}\n{{ content }}"
        )

    def test_preferences_exposes_embedding_template(self):
        schema = self.registry.get("preferences")
        assert schema.embedding_template == "{{ user }}\n\n{{ topic }}\n\n{{ content }}"

    def test_entities_exposes_embedding_template(self):
        schema = self.registry.get("entities")
        assert schema.embedding_template == "{{ category }}\n\n{{ name }}\n\n{{ content }}"

    def test_trajectories_exposes_retrieval_anchor_template(self):
        schema = self.registry.get("trajectories")
        assert schema.embedding_template == "{{ trajectory_name }}\n\n{{ retrieval_anchor }}"

    def test_trajectories_exposes_immutable_task_query(self):
        schema = self.registry.get("trajectories")
        fields = {field.name: field for field in schema.fields}

        assert "task_query" in fields
        assert fields["task_query"].merge_op == MergeOp.IMMUTABLE


class TestContentTemplateRendering:
    def test_content_template_can_access_content_extra_fields_and_extract_context(self):
        memory_file = MemoryFile(
            content="Body content",
            extra_fields={"title": "Road Trip", "ranges": "0-1"},
        )
        extract_context = SimpleNamespace(get_year=lambda ranges: "2026")

        rendered = MemoryFileUtils.write(
            memory_file,
            content_template="{{ title }} | {{ content }} | {{ extract_context.get_year(ranges) }}",
            extract_context=extract_context,
        )

        assert rendered.startswith("Road Trip | Body content | 2026")

    def test_content_template_render_failure_is_logged_before_plain_content_fallback(
        self, caplog, request
    ):
        memory_file = MemoryFile(
            content="Body content",
            extra_fields={"title": "Road Trip", "ranges": "0-1"},
        )
        extract_context = SimpleNamespace(
            get_year=Mock(side_effect=RuntimeError("template render failed"))
        )

        from openviking.session.memory.utils import memory_file_utils as log_module

        log_module.logger.addHandler(caplog.handler)
        request.addfinalizer(lambda: log_module.logger.removeHandler(caplog.handler))
        with caplog.at_level("INFO", logger="openviking.session.memory.utils.memory_file_utils"):
            rendered = MemoryFileUtils.write(
                memory_file,
                content_template="{{ title }} | {{ content }} | {{ extract_context.get_year(ranges) }}",
                extract_context=extract_context,
            )
        assert rendered.startswith("Body content")
        records = [
            record
            for record in caplog.records
            if record.name == "openviking.session.memory.utils.memory_file_utils"
        ]
        assert len(records) == 1 and records[0].levelname == "INFO"
        assert "Body content" not in records[0].getMessage()


class TestEmbeddingTextConstruction:
    @pytest.mark.asyncio
    @pytest.mark.parametrize(
        ("tags", "mode", "expected_mode"),
        [
            (["team=search"], "replace", "replace"),
            (["env=prod"], "append", "append"),
            ([], "clear", "replace"),
        ],
    )
    async def test_vectorization_preserves_write_tag_mode(self, tags, mode, expected_mode):
        registry = MemoryTypeRegistry(load_schemas=False)
        memory_dir = builtin_memory_templates_dir()
        registry.load_from_yaml(str(memory_dir / "trajectories.yaml"))
        uri = "viking://user/alice/memories/trajectories/exchange.md"
        updater = MemoryUpdater(registry=registry, vikingdb=Mock())
        updater._viking_fs = Mock()
        updater._viking_fs.read_file = AsyncMock(
            return_value=MemoryFileUtils.write(
                MemoryFile(
                    uri=uri,
                    memory_type="trajectories",
                    content="# exchange\nbody",
                    extra_fields={
                        "trajectory_name": "exchange",
                        "retrieval_anchor": "Stage: final",
                    },
                )
            )
        )
        updater._vikingdb.enqueue_embedding_msg = AsyncMock(return_value=True)
        result = MemoryUpdateResult()
        result.add_written(uri)

        with patch.object(EmbeddingMsgConverter, "from_context") as mock_from_context:
            mock_from_context.side_effect = lambda context: SimpleNamespace(
                telemetry_id=None,
                id="msg-1",
                message=context.get_vectorization_text(),
                context_data={},
            )
            await updater._vectorize_memories(
                result,
                SimpleNamespace(user=None, account_id="default"),
                uri_memory_type_map={uri: "trajectories"},
                ingest_options=IngestOptions(search_tags=tags, search_tag_mode=mode),
            )

        embedding_msg = updater._vikingdb.enqueue_embedding_msg.await_args.args[0]
        assert embedding_msg.context_data["search_tags"] == tags
        assert embedding_msg.context_data["_upsert_options"] == {"search_tag_mode": expected_mode}

    @pytest.mark.asyncio
    async def test_trajectory_vectorization_adds_source_experience_search_tags(self):
        registry = MemoryTypeRegistry(load_schemas=False)
        memory_dir = builtin_memory_templates_dir()
        registry.load_from_yaml(str(memory_dir / "trajectories.yaml"))
        experience_uri = "viking://user/alice/memories/experiences/exchange.md"
        trajectory_uri = "viking://user/alice/memories/trajectories/exchange.md"
        updater = MemoryUpdater(registry=registry, vikingdb=Mock())
        updater._viking_fs = Mock()
        updater._viking_fs.read_file = AsyncMock(
            return_value=MemoryFileUtils.write(
                MemoryFile(
                    uri=trajectory_uri,
                    memory_type="trajectories",
                    content="# exchange\nbody",
                    extra_fields={
                        "trajectory_name": "exchange",
                        "retrieval_anchor": "Stage: final",
                    },
                )
            )
        )
        updater._vikingdb.enqueue_embedding_msg = AsyncMock(return_value=True)
        result = MemoryUpdateResult()
        result.add_written(trajectory_uri)
        ctx = SimpleNamespace(user=None, account_id="default")

        with patch.object(EmbeddingMsgConverter, "from_context") as mock_from_context:
            mock_from_context.side_effect = lambda context: SimpleNamespace(
                telemetry_id=None,
                id="msg-1",
                message=context.get_vectorization_text(),
                context_data={},
            )
            await updater._vectorize_memories(
                result,
                ctx,
                uri_memory_type_map={trajectory_uri: "trajectories"},
                search_tags_by_uri={
                    trajectory_uri: [experience_source_tag(experience_uri)],
                },
            )

        embedding_msg = updater._vikingdb.enqueue_embedding_msg.await_args.args[0]
        assert embedding_msg.context_data["search_tags"] == [experience_source_tag(experience_uri)]
        assert embedding_msg.context_data["_upsert_options"] == {
            "search_tag_mode": "append",
            "extracted_memory_type": "trajectories",
        }

    @pytest.mark.asyncio
    async def test_direct_refresh_does_not_infer_the_memory_type_from_a_peer_path(self):
        uri = "viking://user/alice/peers/memories/memories/events/event.md"
        viking_fs = Mock(read_file=AsyncMock(return_value="# Event body"))
        vikingdb = Mock(has_queue_manager=True)
        vikingdb.enqueue_embedding_msg = AsyncMock(return_value=True)
        with patch(
            "openviking.session.memory.memory_type_registry.get_default_registry",
            return_value=MemoryTypeRegistry(load_schemas=False),
        ):
            refreshed = await MemoryUpdater.refresh_file_embedding(
                viking_fs=viking_fs,
                vikingdb=vikingdb,
                uri=uri,
                memory_type="memories",
                ctx=SimpleNamespace(user=None, account_id="default"),
            )
        assert refreshed
        message = vikingdb.enqueue_embedding_msg.await_args.args[0]
        assert "search_tags" not in message.context_data
        assert "_upsert_options" not in message.context_data

    @pytest.mark.asyncio
    async def test_embedding_template_overrides_plain_content(self):
        registry = MemoryTypeRegistry(load_schemas=False)
        registry._types["entities"] = registry._parse_memory_type(
            {
                "memory_type": "entities",
                "directory": "viking://user/{{ user_space }}/memories/entities",
                "filename_template": "{{ name }}.md",
                "embedding_template": "{{ category }} -> {{ name }} -> {{ content }}",
                "fields": [
                    {"name": "category", "type": "string"},
                    {"name": "name", "type": "string"},
                    {"name": "content", "type": "string"},
                ],
            }
        )

        updater = MemoryUpdater(registry=registry, vikingdb=Mock())
        updater._viking_fs = Mock()
        updater._viking_fs.read_file = AsyncMock(
            return_value=MemoryFileUtils.write(
                MemoryFile(
                    uri="viking://user/alice/memories/entities/person/alice.md",
                    memory_type="entities",
                    content="Plain body",
                    extra_fields={"category": "person", "name": "alice"},
                )
            )
        )
        updater._vikingdb.enqueue_embedding_msg = AsyncMock(return_value=True)

        result = MemoryUpdateResult()
        result.add_written("viking://user/alice/memories/entities/person/alice.md")
        ctx = SimpleNamespace(user=None, account_id="default")

        with patch.object(EmbeddingMsgConverter, "from_context") as mock_from_context:
            mock_from_context.side_effect = lambda context: SimpleNamespace(
                telemetry_id=None,
                id="msg-1",
                message=context.get_vectorization_text(),
                context_data={},
            )
            await updater._vectorize_memories(
                result,
                ctx,
                extract_context=None,
                uri_memory_type_map={
                    "viking://user/alice/memories/entities/person/alice.md": "entities"
                },
            )

        vector_text = mock_from_context.call_args[0][0].get_vectorization_text()
        assert vector_text == "person -> alice -> Plain body"

    @pytest.mark.asyncio
    async def test_plain_content_fallback_still_works(self):
        registry = MemoryTypeRegistry(load_schemas=False)
        registry._types["notes"] = registry._parse_memory_type(
            {
                "memory_type": "notes",
                "directory": "viking://user/{{ user_space }}/memories/notes",
                "filename_template": "{{ slug }}.md",
                "fields": [
                    {"name": "slug", "type": "string"},
                    {"name": "content", "type": "string"},
                ],
            }
        )

        updater = MemoryUpdater(registry=registry, vikingdb=Mock())
        updater._viking_fs = Mock()
        updater._viking_fs.read_file = AsyncMock(
            return_value=MemoryFileUtils.write(
                MemoryFile(
                    uri="viking://user/alice/memories/notes/example.md",
                    memory_type="notes",
                    content="Fallback plain body",
                    extra_fields={"slug": "example"},
                )
            )
        )
        updater._vikingdb.enqueue_embedding_msg = AsyncMock(return_value=True)

        result = MemoryUpdateResult()
        result.add_written("viking://user/alice/memories/notes/example.md")
        ctx = SimpleNamespace(user=None, account_id="default")

        with patch.object(EmbeddingMsgConverter, "from_context") as mock_from_context:
            mock_from_context.side_effect = lambda context: SimpleNamespace(
                telemetry_id=None,
                id="msg-1",
                message=context.get_vectorization_text(),
                context_data={},
            )
            await updater._vectorize_memories(
                result,
                ctx,
                extract_context=None,
                uri_memory_type_map={"viking://user/alice/memories/notes/example.md": "notes"},
            )

        vector_text = mock_from_context.call_args[0][0].get_vectorization_text()
        assert vector_text == "Fallback plain body"

    @pytest.mark.asyncio
    async def test_embedding_template_receives_extract_context(self):
        registry = MemoryTypeRegistry(load_schemas=False)
        registry._types["events"] = registry._parse_memory_type(
            {
                "memory_type": "events",
                "directory": "viking://user/{{ user_space }}/memories/events",
                "filename_template": "{{ event_name }}.md",
                "embedding_template": "{{ extract_context.get_year(ranges) }} {{ content }}",
                "fields": [
                    {"name": "event_name", "type": "string"},
                    {"name": "ranges", "type": "string"},
                    {"name": "content", "type": "string"},
                ],
            }
        )

        updater = MemoryUpdater(registry=registry, vikingdb=Mock())
        updater._viking_fs = Mock()
        updater._viking_fs.read_file = AsyncMock(
            return_value=MemoryFileUtils.write(
                MemoryFile(
                    uri="viking://user/alice/memories/events/trip.md",
                    memory_type="events",
                    content="Trip summary",
                    extra_fields={"event_name": "trip", "ranges": "0-1"},
                )
            )
        )
        updater._vikingdb.enqueue_embedding_msg = AsyncMock(return_value=True)

        result = MemoryUpdateResult()
        result.add_written("viking://user/alice/memories/events/trip.md")
        ctx = SimpleNamespace(user=None, account_id="default")
        extract_context = SimpleNamespace(get_year=lambda ranges: "2026")

        with patch.object(EmbeddingMsgConverter, "from_context") as mock_from_context:
            mock_from_context.side_effect = lambda context: SimpleNamespace(
                telemetry_id=None,
                id="msg-1",
                message=context.get_vectorization_text(),
                context_data={},
            )
            await updater._vectorize_memories(
                result,
                ctx,
                extract_context=extract_context,
                uri_memory_type_map={"viking://user/alice/memories/events/trip.md": "events"},
            )

        vector_text = mock_from_context.call_args[0][0].get_vectorization_text()
        assert vector_text == "2026 Trip summary"

    @pytest.mark.asyncio
    async def test_embedding_template_render_failure_falls_back_to_plain_content(self):
        registry = MemoryTypeRegistry(load_schemas=False)
        registry._types["events"] = registry._parse_memory_type(
            {
                "memory_type": "events",
                "directory": "viking://user/{{ user_space }}/memories/events",
                "filename_template": "{{ event_name }}.md",
                "embedding_template": "{{ extract_context.get_year(ranges) }} {{ content }}",
                "fields": [
                    {"name": "event_name", "type": "string"},
                    {"name": "ranges", "type": "string"},
                    {"name": "content", "type": "string"},
                ],
            }
        )

        updater = MemoryUpdater(registry=registry, vikingdb=Mock())
        updater._viking_fs = Mock()
        updater._viking_fs.read_file = AsyncMock(
            return_value=MemoryFileUtils.write(
                MemoryFile(
                    uri="viking://user/alice/memories/events/trip.md",
                    memory_type="events",
                    content="Trip summary",
                    extra_fields={"event_name": "trip", "ranges": "0-1"},
                )
            )
        )
        updater._vikingdb.enqueue_embedding_msg = AsyncMock(return_value=True)

        result = MemoryUpdateResult()
        result.add_written("viking://user/alice/memories/events/trip.md")
        ctx = SimpleNamespace(user=None, account_id="default")

        with patch.object(EmbeddingMsgConverter, "from_context") as mock_from_context:
            mock_from_context.side_effect = lambda context: SimpleNamespace(
                telemetry_id=None,
                id="msg-1",
                message=context.get_vectorization_text(),
                context_data={},
            )
            await updater._vectorize_memories(
                result,
                ctx,
                extract_context=None,
                uri_memory_type_map={"viking://user/alice/memories/events/trip.md": "events"},
            )

        vector_text = mock_from_context.call_args[0][0].get_vectorization_text()
        assert vector_text == "Trip summary"

    @pytest.mark.asyncio
    async def test_embedding_template_missing_variable_falls_back_to_plain_content(self):
        registry = MemoryTypeRegistry(load_schemas=False)
        registry._types["events"] = registry._parse_memory_type(
            {
                "memory_type": "events",
                "directory": "viking://user/{{ user_space }}/memories/events",
                "filename_template": "{{ event_name }}.md",
                "embedding_template": "{{ missing_field }} {{ content }}",
                "fields": [
                    {"name": "event_name", "type": "string"},
                    {"name": "content", "type": "string"},
                ],
            }
        )

        updater = MemoryUpdater(registry=registry, vikingdb=Mock())
        updater._viking_fs = Mock()
        updater._viking_fs.read_file = AsyncMock(
            return_value=MemoryFileUtils.write(
                MemoryFile(
                    uri="viking://user/alice/memories/events/trip.md",
                    memory_type="events",
                    content="Trip summary",
                    extra_fields={"event_name": "trip"},
                )
            )
        )
        updater._vikingdb.enqueue_embedding_msg = AsyncMock(return_value=True)

        result = MemoryUpdateResult()
        result.add_written("viking://user/alice/memories/events/trip.md")
        ctx = SimpleNamespace(user=None, account_id="default")

        with patch.object(EmbeddingMsgConverter, "from_context") as mock_from_context:
            mock_from_context.side_effect = lambda context: SimpleNamespace(
                telemetry_id=None,
                id="msg-1",
                message=context.get_vectorization_text(),
                context_data={},
            )
            await updater._vectorize_memories(
                result,
                ctx,
                extract_context=None,
                uri_memory_type_map={"viking://user/alice/memories/events/trip.md": "events"},
            )

        vector_text = mock_from_context.call_args[0][0].get_vectorization_text()
        assert vector_text == "Trip summary"

    @pytest.mark.asyncio
    async def test_memory_abstract_truncated_to_50000_bytes_before_vector_write(self):
        registry = MemoryTypeRegistry(load_schemas=False)
        registry._types["events"] = registry._parse_memory_type(
            {
                "memory_type": "events",
                "directory": "viking://user/{{ user_space }}/memories/events",
                "filename_template": "{{ event_name }}.md",
                "fields": [
                    {"name": "event_name", "type": "string"},
                    {"name": "content", "type": "string"},
                ],
            }
        )

        long_content = "你" * 20_000  # 60,000 UTF-8 bytes
        updater = MemoryUpdater(registry=registry, vikingdb=Mock())
        updater._viking_fs = Mock()
        updater._viking_fs.read_file = AsyncMock(
            return_value=MemoryFileUtils.write(
                MemoryFile(
                    uri="viking://user/alice/memories/events/trip.md",
                    memory_type="events",
                    content=long_content,
                    extra_fields={"event_name": "trip"},
                )
            )
        )
        updater._vikingdb.enqueue_embedding_msg = AsyncMock(return_value=True)

        result = MemoryUpdateResult()
        result.add_written("viking://user/alice/memories/events/trip.md")
        ctx = SimpleNamespace(user=None, account_id="default")

        with patch.object(EmbeddingMsgConverter, "from_context") as mock_from_context:
            mock_from_context.side_effect = lambda context: SimpleNamespace(
                telemetry_id=None,
                id="msg-1",
                message=context.get_vectorization_text(),
                context_data={},
            )
            await updater._vectorize_memories(
                result,
                ctx,
                extract_context=None,
                uri_memory_type_map={"viking://user/alice/memories/events/trip.md": "events"},
            )

        memory_context = mock_from_context.call_args[0][0]
        assert len(memory_context.abstract.encode("utf-8")) <= 50_000
        assert memory_context.abstract.encode("utf-8").decode("utf-8") == memory_context.abstract
