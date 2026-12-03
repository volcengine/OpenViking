# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Regression tests for directory proposal, inspection, and confirmation."""

import json
from functools import partial
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from openviking.message import Message, TextPart
from openviking.models.vlm.base import ToolCall, VLMResponse
from openviking.server.identity import RequestContext, Role
from openviking.session.memory.dataclass import MemoryFile
from openviking.session.memory.extract_loop import ExtractLoop
from openviking.session.memory.memory_isolation_handler import MemoryIsolationHandler
from openviking.session.memory.memory_type_registry import (
    MemoryTypeRegistry,
    builtin_memory_templates_dir,
)
from openviking.session.memory.session_extract_context_provider import SessionExtractContextProvider
from openviking.session.memory.utils.memory_file_utils import MemoryFileUtils
from openviking_cli.exceptions import NotFoundError
from openviking_cli.session.user_id import UserIdentifier

ROOT = "viking://user/u1/memories/entities"
SOURCE = f"{ROOT}/legacy_tools"
TARGET = f"{ROOT}/tools"
UNRELATED = f"{ROOT}/travel"
SOURCE_CARD = f"{SOURCE}/probe.md"
TARGET_CARD = f"{TARGET}/probe.md"
ORDINARY_CARD = f"{ROOT}/products/flower.md"
CONVERSATION = "The Flower product was released in 2025."
PRELOADED_CONTENT = "The tool probe reads data."
COLLIDING_CONTENT = "The older probe records test samples."


class DirectoryFS:
    def __init__(self):
        self.directories = {ROOT: {}, SOURCE: {}, TARGET: {}, UNRELATED: {}}
        self.directories[ROOT] = {
            uri.rsplit("/", 1)[-1]: True for uri in (SOURCE, TARGET, UNRELATED)
        }
        self.files = {}
        self.listed = []
        self.add_card(SOURCE_CARD, PRELOADED_CONTENT)

    def add_card(self, uri, content):
        parent, filename = uri.rsplit("/", 1)
        self.directories.setdefault(parent, {})[filename] = False
        self.files[uri] = MemoryFileUtils.write(
            MemoryFile(
                uri=uri,
                memory_type="entities",
                content=content,
                extra_fields={"category": parent.rsplit("/", 1)[-1], "name": filename[:-3]},
            )
        )

    async def ls(self, uri, **kwargs):
        self.listed.append(uri)
        return [
            {"name": name, "uri": f"{uri}/{name}", "isDir": is_dir}
            for name, is_dir in self.directories[uri].items()
        ]

    async def stat(self, uri, **kwargs):
        if uri not in self.directories:
            raise NotFoundError(uri)
        return {"isDir": True}

    async def read_file(self, uri, **kwargs):
        if uri not in self.files:
            raise NotFoundError(uri)
        return self.files[uri]

    def _get_vector_store(self):
        return None

    async def _ensure_access(self, *args, **kwargs):
        pass

    async def _ensure_file_changes_allowed(self, *args, **kwargs):
        pass


def _plan(output_format, destination=None, *, ordinary=True):
    if output_format == "python":
        calls = []
        if ordinary:
            calls.append(
                f'sdk.create_entities(category="products", name="flower", content="{CONVERSATION}")'
            )
        if destination:
            calls.append(f'sdk.merge_dirs(source_uri="{SOURCE}", target_uri="{destination}")')
        return "\n".join([*calls, "sdk.commit()"])

    plan = {}
    if ordinary:
        plan["entities"] = [
            {"page_id": 100, "category": "products", "name": "flower", "content": CONVERSATION}
        ]
    if destination:
        plan["directory_merges"] = [
            {"operation": "merge", "source_uri": SOURCE, "target_uri": destination}
        ]
    return json.dumps(plan)


def _tool_request(name, *uris):
    return VLMResponse(
        tool_calls=[ToolCall(f"{name}-{i}", name, {"uri": uri}) for i, uri in enumerate(uris)],
        finish_reason="tool_calls",
    )


@pytest.fixture(params=["python", "json"])
def extraction(monkeypatch, request):
    output_format, memory_types = (
        request.param if isinstance(request.param, tuple) else (request.param, ("entities",))
    )
    config = SimpleNamespace(
        memory=SimpleNamespace(
            eager_prefetch=True,
            prefetch_search_topn=5,
            maintenance_review_tokens=2048,
            link_enabled=False,
            extraction_output_format=output_format,
        ),
        output_language_override=None,
    )
    for path in (
        "openviking.session.memory.extract_loop.get_openviking_config",
        "openviking.session.memory.session_extract_context_provider.get_openviking_config",
        "openviking_cli.utils.config.get_openviking_config",
    ):
        monkeypatch.setattr(path, lambda: config)
    fs = DirectoryFS()

    async def physical_listing(_fs, uri, ctx):
        return fs.directories[uri]

    monkeypatch.setattr(
        "openviking.session.memory.extract_loop.memory_directory_entries", physical_listing
    )
    ctx = RequestContext(user=UserIdentifier("acc", "u1"), role=Role.USER)
    registry = MemoryTypeRegistry(load_schemas=False)
    registry.load_from_directory(str(builtin_memory_templates_dir()))
    provider = SessionExtractContextProvider(
        messages=[
            Message(
                id="m1",
                role="user",
                parts=[TextPart(CONVERSATION)],
                created_at="2026-03-01T04:05:06Z",
            )
        ],
        ctx=ctx,
        viking_fs=fs,
        memory_registry=registry,
        output_language_override="en",
    )
    handler = MemoryIsolationHandler(
        ctx, provider.get_extract_context(), allowed_memory_types=set(memory_types)
    )
    provider._isolation_handler = handler
    provider.search_files = AsyncMock(return_value=[SOURCE_CARD])
    requests = []

    async def run(*responses, max_iterations=3):
        responses = iter(responses)

        async def complete(*, messages, tools, **kwargs):
            requests.append((list(messages), [tool["function"]["name"] for tool in tools]))
            return next(responses)

        loop = ExtractLoop(
            vlm=SimpleNamespace(model="test-model", get_completion_async=complete),
            viking_fs=fs,
            context_provider=provider,
            ctx=ctx,
            isolation_handler=handler,
            max_iterations=max_iterations,
            max_output_tokens=2048,
        )
        return await loop.run()

    return SimpleNamespace(
        fs=fs,
        search_files=provider.search_files,
        requests=requests,
        run=run,
        plan=partial(_plan, output_format),
        output_format=output_format,
    )


def _write_uris(operations):
    return {uri for operation in operations.upsert_operations for uri in operation.uris}


@pytest.mark.parametrize("destination", [None, f"{ROOT}/missing"])
async def test_no_valid_candidate_finishes_on_first_response(extraction, destination):
    operations, _ = await extraction.run(extraction.plan(destination))

    [(messages, tools)] = extraction.requests
    assert tools == []
    prompt = json.dumps(messages)
    assert CONVERSATION in prompt
    assert PRELOADED_CONTENT in prompt
    assert "Prefetched Memory Directory Inventory" in prompt
    assert "legacy_tools" in prompt and "travel" in prompt
    assert _write_uris(operations) == {ORDINARY_CARD}
    assert operations.directory_merges == []
    assert extraction.fs.listed == [ROOT]


async def test_valid_candidate_only_lists_its_directories_and_confirms_merge(extraction):
    proposal = extraction.plan(TARGET)
    operations, calls = await extraction.run(
        proposal,
        _tool_request("ls", SOURCE, TARGET, UNRELATED),
        proposal,
        max_iterations=1,
    )

    assert [tools for _, tools in extraction.requests] == [[], ["ls"], []]
    inspection = extraction.requests[1][0]
    assert {"role": "assistant", "content": proposal} not in inspection
    assert any(
        "Selected Directory Operations" in message.get("content", "")
        and SOURCE in message["content"]
        and TARGET in message["content"]
        for message in inspection
    )
    assert set(extraction.fs.listed) == {ROOT, SOURCE, TARGET}
    rejected = next(call for call in calls if call["params"]["uri"] == UNRELATED)
    assert "error" in rejected["result"]
    assert [(merge.source_uri, merge.target_uri) for merge in operations.directory_merges] == [
        (SOURCE, TARGET)
    ]
    assert _write_uris(operations) == {ORDINARY_CARD, TARGET_CARD}
    migration = next(op for op in operations.upsert_operations if op.directory_migration)
    assert migration.old_memory_file_content.uri == SOURCE_CARD
    assert migration.memory_fields["category"] == "tools"


@pytest.mark.parametrize("extraction", ["json"], indirect=True)
async def test_case_only_replacement_carries_the_observed_target_without_an_edit(extraction):
    source_dir = f"{ROOT}/Tools"
    source_card = f"{source_dir}/probe.md"
    extraction.fs.directories[ROOT]["Tools"] = True
    extraction.fs.add_card(source_card, PRELOADED_CONTENT)
    target_content = f"{PRELOADED_CONTENT}\nIt also exports logs."
    extraction.fs.add_card(TARGET_CARD, target_content)
    extraction.search_files.return_value = [source_card, TARGET_CARD]
    proposal = {"directory_merges": [{"source_uri": source_dir, "target_uri": TARGET}]}
    final = {**proposal, "delete_ids": [{"delete_page_id": 1, "replacement_page_id": 2}]}

    operations, _ = await extraction.run(
        json.dumps(proposal), _tool_request("ls", source_dir, TARGET), json.dumps(final)
    )

    assert operations.upsert_operations == []
    assert operations.delete_replacements == {source_card: TARGET_CARD}
    [merge] = operations.directory_merges
    observed_target = merge._replacement_targets[source_card]
    assert observed_target.uri == TARGET_CARD
    assert observed_target.content == target_content
    assert "_replacement_targets" not in merge.model_dump()


@pytest.mark.parametrize("extraction", ["json"], indirect=True)
async def test_case_only_merge_defers_when_ordinary_extraction_deletes_a_source_card(extraction):
    source_dir = f"{ROOT}/Tools"
    source_card = f"{source_dir}/probe.md"
    extraction.fs.directories[ROOT]["Tools"] = True
    extraction.fs.add_card(source_card, PRELOADED_CONTENT)
    extraction.fs.add_card(TARGET_CARD, COLLIDING_CONTENT)
    extraction.search_files.return_value = [source_card, TARGET_CARD]
    plan = {
        "directory_merges": [
            {"source_uri": source_dir, "target_uri": TARGET},
            {"source_uri": TARGET, "target_uri": f"{ROOT}/renamed_tools", "operation": "rename"},
        ],
    }
    draft = {**plan, "delete_ids": [{"delete_page_id": 1, "replacement_page_id": None}]}

    operations, _ = await extraction.run(
        json.dumps(draft), _tool_request("ls", source_dir, TARGET), json.dumps(plan)
    )

    assert set(extraction.fs.listed) == {ROOT, source_dir, TARGET}
    assert [file.uri for file in operations.delete_file_contents] == [source_card]
    assert operations.delete_replacements == {}
    assert operations.directory_merges == []


@pytest.mark.parametrize("followup", ["incomplete_listing", "empty", "truncated"])
async def test_unconfirmed_merge_keeps_ordinary_changes(extraction, followup):
    proposal = extraction.plan(TARGET)
    listings = _tool_request("ls", SOURCE, TARGET)
    if followup == "incomplete_listing":
        listings = _tool_request("ls", SOURCE)
        final = proposal
    elif followup == "empty":
        final = extraction.plan(ordinary=False)
    else:
        final = VLMResponse(content="truncated", finish_reason="length")

    operations, _ = await extraction.run(proposal, listings, final)

    assert len(extraction.requests) == 3
    assert operations.directory_merges == []
    assert _write_uris(operations) == {ORDINARY_CARD}


async def test_inspection_exposes_read_only_for_unread_filename_collision(extraction):
    extraction.fs.add_card(TARGET_CARD, COLLIDING_CONTENT)
    proposal = extraction.plan(TARGET)
    operations, calls = await extraction.run(
        proposal,
        _tool_request("ls", SOURCE, TARGET),
        _tool_request("read", TARGET_CARD, f"{UNRELATED}/route.md"),
        proposal,
    )

    assert [tools for _, tools in extraction.requests] == [[], ["ls"], ["read"], []]
    reads = {call["params"]["uri"]: call["result"] for call in calls if call["tool_name"] == "read"}
    assert COLLIDING_CONTENT in reads[TARGET_CARD]["content"]
    assert "error" in reads[f"{UNRELATED}/route.md"]
    assert _write_uris(operations) == {ORDINARY_CARD}


async def test_separate_listings_leave_a_read_turn_for_filename_collision(extraction):
    extraction.fs.add_card(TARGET_CARD, COLLIDING_CONTENT)
    proposal = extraction.plan(TARGET)
    confirmation = _probe_plan(
        extraction, TARGET, f"{COLLIDING_CONTENT}\n{PRELOADED_CONTENT}", replace_source=True
    )
    operations, calls = await extraction.run(
        proposal,
        _tool_request("ls", SOURCE),
        _tool_request("ls", TARGET),
        _tool_request("read", TARGET_CARD),
        confirmation,
        max_iterations=1,
    )

    assert [tools for _, tools in extraction.requests] == [[], ["ls"], ["ls"], ["read"], []]
    [read] = [call for call in calls if call["tool_name"] == "read"]
    assert read["params"]["uri"] == TARGET_CARD
    assert COLLIDING_CONTENT in read["result"]["content"]
    assert [(merge.source_uri, merge.target_uri) for merge in operations.directory_merges] == [
        (SOURCE, TARGET)
    ]
    assert operations.delete_replacements == {SOURCE_CARD: TARGET_CARD}
    assert _write_uris(operations) == {ORDINARY_CARD, TARGET_CARD}


async def test_merge_only_confirmation_preserves_first_pass_ordinary_changes(extraction):
    operations, _ = await extraction.run(
        extraction.plan(TARGET),
        _tool_request("ls", SOURCE, TARGET),
        extraction.plan(TARGET, ordinary=False),
    )

    assert [(merge.source_uri, merge.target_uri) for merge in operations.directory_merges] == [
        (SOURCE, TARGET)
    ]
    assert _write_uris(operations) == {ORDINARY_CARD, TARGET_CARD}


async def test_directory_confirmation_ignores_unrelated_card_changes(extraction):
    extraction.fs.add_card(TARGET_CARD, COLLIDING_CONTENT)
    extraction.search_files.return_value = [SOURCE_CARD, TARGET_CARD]
    confirmation = extraction.plan(TARGET).replace(CONVERSATION, "Discard this unrelated edit.")
    operations, _ = await extraction.run(
        extraction.plan(TARGET),
        _tool_request("ls", SOURCE, TARGET),
        confirmation,
    )

    ordinary = next(op for op in operations.upsert_operations if ORDINARY_CARD in op.uris)
    assert ordinary.memory_fields["content"] == CONVERSATION
    assert _write_uris(operations) == {ORDINARY_CARD}
    assert operations.directory_merges


def _probe_plan(extraction, destination, content, *, ordinary=False, replace_source=False):
    proposal = extraction.plan(destination, ordinary=ordinary)
    if extraction.output_format == "python":
        commands = [
            proposal.removesuffix("sdk.commit()"),
            f"entities_2.content.update({content!r})",
        ]
        if replace_source:
            commands.append("entities_1.delete(replacement=entities_2)")
        return "\n".join([*commands, "sdk.commit()"])

    payload = json.loads(proposal)
    payload.setdefault("entities", []).append(
        {"page_id": 2, "category": "tools", "name": "probe", "content": content}
    )
    if replace_source:
        payload["delete_ids"] = [{"delete_page_id": 1, "replacement_page_id": 2}]
    return json.dumps(payload)


@pytest.mark.parametrize("confirmed", [True, False], ids=["confirmed", "withdrawn"])
async def test_directory_collision_can_revise_only_its_first_pass_card(extraction, confirmed):
    extraction.fs.add_card(TARGET_CARD, COLLIDING_CONTENT)
    extraction.search_files.return_value = [SOURCE_CARD, TARGET_CARD]
    first_content = f"{COLLIDING_CONTENT}\nIt now also exports logs."
    merged_content = f"{first_content}\n{PRELOADED_CONTENT}"
    proposal = _probe_plan(extraction, TARGET, first_content, ordinary=True)
    confirmation = _probe_plan(
        extraction, TARGET if confirmed else None, merged_content, replace_source=True
    )
    operations, _ = await extraction.run(
        proposal, _tool_request("ls", SOURCE, TARGET), confirmation
    )

    inspection = extraction.requests[-1][0]
    assert {"role": "assistant", "content": proposal} not in inspection
    assert "It now also exports logs." in json.dumps(inspection)
    assert _write_uris(operations) == {ORDINARY_CARD, TARGET_CARD}
    [target] = [op for op in operations.upsert_operations if TARGET_CARD in op.uris]
    assert target.memory_fields["content"] == (merged_content if confirmed else first_content)
    assert operations.delete_replacements == ({SOURCE_CARD: TARGET_CARD} if confirmed else {})
    assert [file.uri for file in operations.delete_file_contents] == (
        [SOURCE_CARD] if confirmed else []
    )
    assert [(merge.source_uri, merge.target_uri) for merge in operations.directory_merges] == (
        [(SOURCE, TARGET)] if confirmed else []
    )


async def test_directory_replacement_preserves_a_first_pass_move(extraction):
    extraction.fs.add_card(TARGET_CARD, COLLIDING_CONTENT)
    extraction.search_files.return_value = [SOURCE_CARD, TARGET_CARD]
    proposal = extraction.plan(TARGET)
    if extraction.output_format == "python":
        proposal = proposal.replace(
            "sdk.commit()", "entities_1.update(category='products')\nsdk.commit()"
        )
    else:
        payload = json.loads(proposal)
        payload["entities"].append({"page_id": 1, "category": "products", "name": "probe"})
        proposal = json.dumps(payload)
    confirmation = _probe_plan(
        extraction, TARGET, f"{COLLIDING_CONTENT}\n{PRELOADED_CONTENT}", replace_source=True
    )
    operations, _ = await extraction.run(
        proposal, _tool_request("ls", SOURCE, TARGET), confirmation
    )

    assert _write_uris(operations) == {ORDINARY_CARD, f"{ROOT}/products/probe.md"}
    assert operations.delete_replacements == {}
    assert operations.delete_file_contents == []
    assert [(merge.source_uri, merge.target_uri) for merge in operations.directory_merges] == [
        (SOURCE, TARGET)
    ]


@pytest.mark.parametrize(
    "extraction", [("json", ("entities", "events"))], indirect=True, ids=["json"]
)
async def test_completed_event_repair_allows_directory_confirmation(extraction):
    draft = json.loads(extraction.plan(TARGET))
    event = {
        "page_id": 101,
        "event_name": "release_confirmed",
        "goal": "release",
        "summary": CONVERSATION,
        "ranges": "0",
    }
    operations, _ = await extraction.run(
        json.dumps({**draft, "events": [{**event, "ranges": "99"}]}),
        json.dumps({"events": [event]}),
        _tool_request("ls", SOURCE, TARGET),
        json.dumps({**draft, "events": [event]}),
    )

    assert [tools for _, tools in extraction.requests] == [[], [], ["ls"], []]
    assert set(extraction.fs.listed) == {ROOT, SOURCE, TARGET}
    event_uri = "viking://user/u1/memories/events/2026/03/01/release_confirmed.md"
    assert event_uri in _write_uris(operations)
    assert [(merge.source_uri, merge.target_uri) for merge in operations.directory_merges] == [
        (SOURCE, TARGET)
    ]


@pytest.mark.parametrize(
    "initial_candidate", [False, True], ids=["ignore-late-proposal", "keep-first-proposal"]
)
async def test_directory_candidates_stay_fixed_during_ordinary_refetch(
    extraction, initial_candidate
):
    previous_content = "Previously saved product facts."
    extraction.fs.add_card(ORDINARY_CARD, previous_content)
    initial = extraction.plan(TARGET if initial_candidate else None)
    revised_content = f"{previous_content} {CONVERSATION}"
    revised = extraction.plan(None if initial_candidate else TARGET).replace(
        CONVERSATION, revised_content
    )
    responses = [initial, revised]
    if initial_candidate:
        responses.extend(
            [_tool_request("ls", SOURCE, TARGET), extraction.plan(TARGET, ordinary=False)]
        )
    operations, _ = await extraction.run(*responses)

    ordinary = next(op for op in operations.upsert_operations if ORDINARY_CARD in op.uris)
    assert ordinary.memory_fields["content"] == revised_content
    refetch = extraction.requests[1][0]
    assert previous_content in json.dumps(refetch)
    assert {"role": "assistant", "content": initial} not in refetch
    assert not any("## Selected Directory Operations" in m.get("content", "") for m in refetch)
    expected_tools = [[], [], ["ls"], []] if initial_candidate else [[], []]
    assert [tools for _, tools in extraction.requests] == expected_tools
    assert [(merge.source_uri, merge.target_uri) for merge in operations.directory_merges] == (
        [(SOURCE, TARGET)] if initial_candidate else []
    )
    assert extraction.fs.listed == ([ROOT, SOURCE, TARGET] if initial_candidate else [ROOT])
