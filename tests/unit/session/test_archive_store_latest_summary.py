# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0

from collections import Counter

import pytest

from openviking.session import archive_store
from openviking.session.archive_store import ArchiveStore
from openviking.storage.abstract_overview import AbstractOverviewFormatError

SESSION_URI = "viking://user/alice/sessions/session"
HISTORY_URI = f"{SESSION_URI}/history"
WM_DONE = '{"enable_working_memory": true}'
WM_RESET = '{"enable_working_memory": true, "context_reset": true}'
INVALID_OVERVIEW = "---\ndirectory: [\n---\nInvalid overview"


def archive_uri(index: int) -> str:
    return f"{HISTORY_URI}/archive_{index:03d}"


class MemoryArchiveFS:
    def __init__(self):
        self.archives: dict[str, dict[str, str | OSError]] = {}
        self.probes: Counter[str] = Counter()
        self.reads: Counter[str] = Counter()
        self.list_offsets: list[int] = []
        self.probe_errors: set[str] = set()
        self.list_error: OSError | None = None

    def add_archive(self, index: int, files: dict[str, str | OSError]) -> str:
        uri = archive_uri(index)
        self.archives[uri] = files
        return uri

    async def ls(self, uri: str, *, node_limit: int, offset: int, ctx) -> list[dict[str, str]]:
        assert uri == HISTORY_URI
        self.list_offsets.append(offset)
        if self.list_error is not None:
            raise self.list_error
        # Insertion order puts the newest archives on the second page.
        page = list(self.archives)[offset : offset + node_limit]
        return [{"name": uri.rsplit("/", 1)[1]} for uri in page]

    async def exists(self, uri: str, *, ctx) -> bool:
        self.probes[uri] += 1
        if uri in self.probe_errors:
            raise OSError(uri)
        archive, name = uri.rsplit("/", 1)
        return name in self.archives[archive]

    async def read_file(self, uri: str, *, ctx) -> str:
        self.reads[uri] += 1
        archive, name = uri.rsplit("/", 1)
        if name not in self.archives[archive]:
            raise FileNotFoundError(uri)
        content = self.archives[archive][name]
        if isinstance(content, OSError):
            raise content
        return content


async def test_latest_completed_overview_only_reads_the_matching_archive():
    fs = MemoryArchiveFS()
    for index in range(1, 1001):
        fs.add_archive(index, {".done": WM_DONE, ".overview.md": f"Overview {index}"})
    match = archive_uri(1000)
    fs.archives[match].update({".abstract.md": "Latest abstract", ".meta.json": "{}"})
    excluded = fs.add_archive(1001, {".done": WM_RESET, ".overview.md": "Excluded"})
    fs.add_archive(1002, {".done": WM_RESET, ".overview.md": "At the boundary"})
    store = ArchiveStore(fs, None, SESSION_URI)

    overview = await store.latest_completed_overview(
        exclude_archive_uri=f"{excluded}/", before_archive_index=1002
    )

    assert overview == "Overview 1000"
    assert fs.list_offsets == [0, 1000]
    assert (sum(fs.probes.values()), sum(fs.reads.values())) == (1, 4)
    assert fs.probes == {f"{match}/.done": 1}
    assert fs.reads == {
        f"{match}/.done": 1,
        f"{match}/.overview.md": 1,
        f"{match}/.abstract.md": 1,
        f"{match}/.meta.json": 1,
    }


@pytest.mark.parametrize(
    ("files", "probe_error"),
    [
        pytest.param({".failed.json": '{"stage": "extract"}'}, False, id="missing-done"),
        pytest.param({".done": WM_RESET}, True, id="done-probe-error"),
        pytest.param({".done": WM_RESET}, False, id="missing-required-overview"),
        pytest.param(
            {".done": WM_RESET, ".overview.md": OSError("read failed")},
            False,
            id="required-overview-read-error",
        ),
        pytest.param(
            {
                ".done": '{"working_memory_enabled": true, "context_reset": true}',
                ".overview.md": " \n\t",
            },
            False,
            id="blank-required-overview-with-old-wm-key",
        ),
    ],
)
async def test_latest_summary_falls_back_when_newer_archive_is_unusable(files, probe_error):
    fs = MemoryArchiveFS()
    older = fs.add_archive(1, {".done": WM_DONE, ".overview.md": "Older overview"})
    newer = fs.add_archive(2, files)
    if probe_error:
        fs.probe_errors.add(f"{newer}/.done")
    store = ArchiveStore(fs, None, SESSION_URI)

    assert await store.latest_completed_overview() == "Older overview"
    assert fs.probes == {f"{newer}/.done": 1, f"{older}/.done": 1}
    assert f"{newer}/.failed.json" not in fs.reads


@pytest.mark.parametrize(
    ("files", "expected_overview", "visited"),
    [
        pytest.param({".done": WM_DONE, ".overview.md": "Older overview"}, "Older overview", 3),
        pytest.param({".done": '{"context_reset": true}'}, "", 3, id="reset"),
        pytest.param({}, "", 4, id="exhausted"),
    ],
)
async def test_latest_completed_overview_logs_visited_degradation(
    files, expected_overview, visited, caplog, request
):
    fs = MemoryArchiveFS()
    fs.add_archive(1, {".done": WM_DONE})
    fs.add_archive(2, files)
    fs.add_archive(3, {".done": "{"})
    fs.add_archive(4, {".done": WM_DONE})
    excluded = fs.add_archive(5, {".done": WM_DONE})
    fs.add_archive(6, {".done": "{"})
    store = ArchiveStore(fs, None, SESSION_URI)

    logger = archive_store.logger
    logger.addHandler(caplog.handler)
    request.addfinalizer(lambda: logger.removeHandler(caplog.handler))
    with caplog.at_level("INFO", logger=logger.name):
        overview = await store.latest_completed_overview(
            exclude_archive_uri=f"{excluded}/", before_archive_index=6
        )

    assert overview == expected_overview
    [record] = [record for record in caplog.records if record.name == logger.name]
    assert record.levelname == "INFO"
    assert record.degraded is True
    assert (record.total, record.failed) == (visited, visited - 1)


@pytest.mark.parametrize(
    "done",
    [
        pytest.param('{"enable_working_memory": false}', id="wm-off"),
        pytest.param("{}", id="legacy"),
        pytest.param(OSError("read failed"), id="done-read-error"),
        pytest.param("{", id="invalid-json"),
        pytest.param("[]", id="non-object"),
    ],
)
async def test_existing_done_can_supply_overview_without_required_wm(done):
    fs = MemoryArchiveFS()
    uri = fs.add_archive(
        1,
        {
            ".done": done,
            ".overview.md": "**Summary**: Derived abstract\nDetails",
            ".meta.json": '{"overview_tokens": 123}',
        },
    )
    store = ArchiveStore(fs, None, SESSION_URI)

    assert await store.latest_completed_summary() == {
        "archive_id": "archive_001",
        "archive_uri": uri,
        "overview": "**Summary**: Derived abstract\nDetails",
        "abstract": "Derived abstract",
        "overview_tokens": 123,
    }


@pytest.mark.parametrize(
    ("files", "read_overview"),
    [
        pytest.param({".done": '{"context_reset": true}'}, False, id="without-wm"),
        pytest.param({".done": WM_RESET, ".overview.md": "Reset overview"}, True, id="with-wm"),
    ],
)
async def test_completed_reset_stops_both_summary_queries(files, read_overview):
    fs = MemoryArchiveFS()
    fs.add_archive(1, {".done": WM_DONE, ".overview.md": "Older overview"})
    reset = fs.add_archive(2, files)
    store = ArchiveStore(fs, None, SESSION_URI)

    assert await store.latest_completed_summary() is None
    assert await store.latest_completed_overview() == ""
    expected_reads = {f"{reset}/.done": 2}
    if read_overview:
        expected_reads[f"{reset}/.overview.md"] = 2
    assert fs.probes == {f"{reset}/.done": 2}
    assert fs.reads == expected_reads


async def test_invalid_overviews_outside_candidates_or_after_match_are_not_parsed():
    fs = MemoryArchiveFS()
    fs.add_archive(1, {".done": WM_DONE, ".overview.md": INVALID_OVERVIEW})
    match = fs.add_archive(2, {".done": WM_DONE, ".overview.md": "Matching overview"})
    excluded = fs.add_archive(3, {".done": WM_RESET, ".overview.md": INVALID_OVERVIEW})
    fs.add_archive(4, {".done": WM_RESET, ".overview.md": INVALID_OVERVIEW})
    fs.add_archive(5, {".done": WM_RESET, ".overview.md": INVALID_OVERVIEW})
    store = ArchiveStore(fs, None, SESSION_URI)

    assert (
        await store.latest_completed_overview(
            exclude_archive_uri=f"{excluded}///", before_archive_index=4
        )
        == "Matching overview"
    )
    assert fs.probes == {f"{match}/.done": 1}


@pytest.mark.parametrize("done", [WM_RESET, "{}"], ids=["required", "legacy"])
async def test_invalid_overview_in_visited_archive_raises(done):
    fs = MemoryArchiveFS()
    fs.add_archive(1, {".done": WM_DONE, ".overview.md": "Older overview"})
    fs.add_archive(2, {".done": done, ".overview.md": INVALID_OVERVIEW})
    store = ArchiveStore(fs, None, SESSION_URI)

    with pytest.raises(AbstractOverviewFormatError):
        await store.latest_completed_summary()


async def test_missing_history_has_no_summary_but_other_listing_errors_propagate():
    fs = MemoryArchiveFS()
    store = ArchiveStore(fs, None, SESSION_URI)
    fs.list_error = FileNotFoundError(HISTORY_URI)

    assert await store.latest_completed_summary() is None

    fs.list_error = OSError("listing failed")
    with pytest.raises(OSError, match="listing failed"):
        await store.latest_completed_summary()


async def test_full_scan_keeps_ascending_order_and_marker_classifications():
    fs = MemoryArchiveFS()
    fs.add_archive(5, {".done": WM_RESET})
    fs.add_archive(2, {".failed.json": '{"stage": "extract"}'})
    fs.add_archive(4, {".done": OSError("read failed")})
    fs.add_archive(1, {})
    fs.add_archive(3, {".done": '{"working_memory_enabled": true}', ".overview.md": "Overview"})
    store = ArchiveStore(fs, None, SESSION_URI)

    states = await store.scan_states()

    assert [(state.index, state.state) for state in states] == [
        (1, "pending"),
        (2, "failed"),
        (3, "completed"),
        (4, "completed"),
        (5, "failed"),
    ]
    assert states[1].failed == {"stage": "extract"}
    assert states[2].done == {"enable_working_memory": True}
    assert states[2].overview == "Overview"
    assert states[3].done == {}
    assert states[4].done == {"enable_working_memory": True, "context_reset": True}
    assert states[4].failed == {
        "stage": "archive_overview",
        "error": "required overview is missing or unreadable",
    }
