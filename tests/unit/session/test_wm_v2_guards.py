# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0

"""Unit tests for WM v2 guards, regex recovery, merge, and pending_tokens.

These tests target pure/static methods on Session and related helpers,
so they don't need a running OpenViking server.
"""

import json
from unittest.mock import AsyncMock

import pytest

from openviking.message.message import Message
from openviking.message.part import ContextPart, TextPart, ToolPart
from openviking.session import working_memory as wm
from openviking.session.session import Session, SessionMeta
from openviking.session.working_memory import WM_SEVEN_SECTIONS

# -----------------------------------------------------------------------
# Helpers
# -----------------------------------------------------------------------


def _make_wm(**section_bodies: str) -> str:
    """Build a valid WM v2 markdown document for test input.

    Keyword args map section short-names (underscored) to body text:
        _make_wm(session_title="Debug Session", current_state="Working")
    Unmapped sections get empty bodies.
    """
    parts = ["# Working Memory", ""]
    for section in WM_SEVEN_SECTIONS:
        key = section.lower().replace(" ", "_").replace("&", "and")
        body = section_bodies.get(key, "")
        parts.append(f"## {section}")
        if body:
            parts.append(body)
        parts.append("")
    return "\n".join(parts).rstrip() + "\n"


def _calc_pending_tokens(tokens: list, keep_recent_count: int) -> int:
    """Mirror the _rebuild_pending_tokens math for unit testing."""
    msgs = [type("M", (), {"estimated_tokens": t})() for t in tokens]
    keep = int(keep_recent_count or 0)
    total = len(msgs)
    if keep <= 0:
        return sum(int(m.estimated_tokens or 0) for m in msgs)
    elif total > keep:
        return sum(int(m.estimated_tokens or 0) for m in msgs[: total - keep])
    return 0


# =======================================================================
# _parse_wm_sections
# =======================================================================


class TestParseWmSections:
    def test_round_trip(self):
        wm_doc = _make_wm(session_title="My Session", current_state="Idle")
        parsed = wm.parse_wm_sections(wm_doc)
        assert parsed["## Session Title"] == "My Session"
        assert parsed["## Current State"] == "Idle"
        assert parsed.get("## Task & Goals", "") == ""

    def test_empty_input(self):
        assert wm.parse_wm_sections("") == {}
        assert wm.parse_wm_sections(None) == {}

    def test_multiline_body(self):
        body = "- item 1\n- item 2\n- item 3"
        wm_doc = _make_wm(key_facts_and_decisions=body)
        parsed = wm.parse_wm_sections(wm_doc)
        assert "item 1" in parsed["## Key Facts & Decisions"]
        assert "item 3" in parsed["## Key Facts & Decisions"]


# =======================================================================
# _wm_extract_bullet_items
# =======================================================================


class TestExtractBulletItems:
    def test_dash_bullets(self):
        items = wm.wm_extract_bullet_items("- foo\n- bar\n- baz")
        assert items == ["foo", "bar", "baz"]

    def test_numbered_list(self):
        items = wm.wm_extract_bullet_items("1. first\n2. second\n3) third")
        assert items == ["first", "second", "third"]

    def test_plain_lines(self):
        items = wm.wm_extract_bullet_items("plain line one\nplain line two")
        assert items == ["plain line one", "plain line two"]

    def test_skips_headings_and_blank(self):
        items = wm.wm_extract_bullet_items("# heading\n\n- real")
        assert items == ["real"]

    def test_empty(self):
        assert wm.wm_extract_bullet_items("") == []
        assert wm.wm_extract_bullet_items(None) == []


# =======================================================================
# _wm_enforce_append_only (Key Facts, Errors & Corrections)
# =======================================================================


class TestEnforceAppendOnly:
    def test_keep_passes_through(self):
        op = {"op": "KEEP"}
        result = wm.wm_enforce_append_only("Key Facts & Decisions", op, "- old fact")
        assert result == {"op": "KEEP"}

    def test_append_passes_through(self):
        op = {"op": "APPEND", "items": ["new item"]}
        result = wm.wm_enforce_append_only("Key Facts & Decisions", op, "- old fact")
        assert result == op

    def test_update_demoted_to_append(self):
        old = "- existing fact"
        op = {"op": "UPDATE", "content": "- existing fact\n- brand new fact"}
        result = wm.wm_enforce_append_only("Key Facts & Decisions", op, old)
        assert result["op"] == "APPEND"
        assert "brand new fact" in result["items"]

    def test_update_with_all_duplicates_becomes_keep(self):
        old = "- fact alpha\n- fact beta"
        op = {"op": "UPDATE", "content": "- fact alpha\n- fact beta"}
        result = wm.wm_enforce_append_only("Key Facts & Decisions", op, old)
        assert result["op"] == "KEEP"

    def test_none_op_becomes_keep(self):
        result = wm.wm_enforce_append_only("Errors & Corrections", None, "old")
        assert result == {"op": "KEEP"}

    def test_unknown_op_becomes_keep(self):
        result = wm.wm_enforce_append_only("Errors & Corrections", {"op": "DELETE"}, "old")
        assert result == {"op": "KEEP"}


# =======================================================================
# _wm_enforce_files_no_regression
# =======================================================================


class TestEnforceFilesNoRegression:
    def test_keep_passes_through(self):
        result = wm.wm_enforce_files_no_regression({"op": "KEEP"}, "- src/main.py")
        assert result == {"op": "KEEP"}

    def test_update_preserving_all_paths(self):
        old = "- src/main.py\n- config.yaml"
        op = {
            "op": "UPDATE",
            "content": "- src/main.py updated\n- config.yaml stays\n- new.ts added",
        }
        result = wm.wm_enforce_files_no_regression(op, old)
        assert result["op"] == "UPDATE"

    def test_update_dropping_path_rejected(self):
        old = "- src/main.py\n- src/utils.ts\n- config.yaml"
        op = {"op": "UPDATE", "content": "- src/main.py\n- config.yaml"}
        result = wm.wm_enforce_files_no_regression(op, old)
        assert result["op"] in ("KEEP", "APPEND")

    def test_update_dropping_path_but_adding_new(self):
        old = "- src/main.py\n- src/utils.ts"
        op = {"op": "UPDATE", "content": "- src/main.py\n- brand_new/file.go"}
        result = wm.wm_enforce_files_no_regression(op, old)
        assert result["op"] in ("KEEP", "APPEND")
        if result["op"] == "APPEND":
            items_text = " ".join(result.get("items", []))
            assert "brand_new/file.go" in items_text

    def test_append_passes_through(self):
        op = {"op": "APPEND", "items": ["new_dir/new_file.rs"]}
        result = wm.wm_enforce_files_no_regression(op, "- src/main.py")
        assert result == op

    def test_none_op(self):
        result = wm.wm_enforce_files_no_regression(None, "old")
        assert result == {"op": "KEEP"}


# =======================================================================
# _wm_enforce_title_stability
# =======================================================================


class TestEnforceTitleStability:
    def test_keep_passes_through(self):
        result = wm.wm_enforce_title_stability({"op": "KEEP"}, "old title")
        assert result == {"op": "KEEP"}

    def test_update_with_overlap_accepted(self):
        op = {"op": "UPDATE", "content": "Debug Session Refinement"}
        result = wm.wm_enforce_title_stability(op, "Debug Session Setup")
        assert result["op"] == "UPDATE"

    def test_update_with_zero_overlap_rejected(self):
        op = {"op": "UPDATE", "content": "Completely Different Topic"}
        result = wm.wm_enforce_title_stability(op, "Database Migration Plan")
        assert result == {"op": "KEEP"}

    def test_empty_old_title_accepts_anything(self):
        op = {"op": "UPDATE", "content": "Brand New Title"}
        result = wm.wm_enforce_title_stability(op, "")
        assert result["op"] == "UPDATE"

    def test_stopwords_only_old_title_accepts(self):
        """When old title has NO meaningful words (all stopwords), any update is accepted."""
        op = {"op": "UPDATE", "content": "The Plan for Notes"}
        result = wm.wm_enforce_title_stability(op, "A Session Title")
        assert result["op"] == "UPDATE"

    def test_meaningful_words_no_overlap_rejected(self):
        op = {"op": "UPDATE", "content": "React Components"}
        result = wm.wm_enforce_title_stability(op, "Python Migration Tools")
        assert result == {"op": "KEEP"}


# =======================================================================
# _wm_enforce_open_issues_resolved
# =======================================================================


class TestEnforceOpenIssuesResolved:
    def test_update_preserving_all_passes(self):
        old = "- bug in auth module\n- slow query on /api/users"
        new_content = (
            "- bug in auth module (investigating)\n- slow query on /api/users\n- new: memory leak"
        )
        op = {"op": "UPDATE", "content": new_content}
        result = wm.wm_enforce_open_issues_resolved(op, old)
        assert result["op"] == "UPDATE"
        assert "memory leak" in result["content"]

    def test_update_silently_dropping_item_restores(self):
        old = "- bug in auth module\n- slow query on /api/users"
        op = {"op": "UPDATE", "content": "- slow query on /api/users"}
        result = wm.wm_enforce_open_issues_resolved(op, old)
        assert result["op"] == "UPDATE"
        assert "silently dropped, restored" in result["content"]
        assert "bug in auth" in result["content"]

    def test_keep_passes_through(self):
        result = wm.wm_enforce_open_issues_resolved({"op": "KEEP"}, "old")
        assert result == {"op": "KEEP"}

    def test_already_restored_item_not_restored_again(self):
        """Items already tagged [silently dropped, restored] should NOT be
        restored a second time -- they had their chance."""
        old = "- [silently dropped, restored] stale follow-up issue\n- fresh unresolved bug"
        op = {"op": "UPDATE", "content": "- fresh unresolved bug"}
        result = wm.wm_enforce_open_issues_resolved(op, old)
        assert "stale follow-up" not in result["content"]
        assert "fresh unresolved bug" in result["content"]

    def test_multi_layer_restored_tags_not_restored(self):
        """Items with nested [silently dropped, restored] tags must not
        be restored again (regression guard for the old accumulation bug)."""
        old = (
            "- [silently dropped, restored] [silently dropped, restored] old issue\n- active issue"
        )
        op = {"op": "UPDATE", "content": "- active issue"}
        result = wm.wm_enforce_open_issues_resolved(op, old)
        assert "old issue" not in result["content"]
        assert "active issue" in result["content"]

    def test_fresh_item_still_restored_once(self):
        """A fresh item (no tag) that gets dropped should be restored with
        the marker exactly once."""
        old = "- never-restored issue\n- kept issue"
        op = {"op": "UPDATE", "content": "- kept issue"}
        result = wm.wm_enforce_open_issues_resolved(op, old)
        assert "[silently dropped, restored]" in result["content"]
        assert "never-restored issue" in result["content"]


# =======================================================================
# _merge_wm_sections
# =======================================================================


@pytest.mark.parametrize(
    ("section", "content"),
    [
        ("Current State", None),
        ("Current State", ["new item"]),
        ("Session Title", {"text": "new item"}),
        ("Open Issues", 42),
    ],
)
def test_merge_keeps_section_with_non_string_update(section, content):
    old = _make_wm(
        **{
            name.lower().replace(" ", "_").replace("&", "and"): "- Existing context"
            for name in WM_SEVEN_SECTIONS
        }
    )
    other = "Current State" if section != "Current State" else "Task & Goals"
    merged = wm.merge_wm_sections(
        old,
        {
            section: {"op": "UPDATE", "content": content},
            other: {"op": "UPDATE", "content": "Valid replacement"},
        },
    )
    sections = wm.parse_wm_sections(merged)
    assert sections[f"## {section}"] == "- Existing context"
    assert sections[f"## {other}"] == "Valid replacement"


class TestMergeWmSections:
    def test_all_keep(self):
        old = _make_wm(session_title="Title", current_state="Working")
        ops = {s: {"op": "KEEP"} for s in WM_SEVEN_SECTIONS}
        result = wm.merge_wm_sections(old, ops)
        assert "## Session Title" in result
        assert "Title" in result
        assert "Working" in result

    def test_update_current_state(self):
        old = _make_wm(current_state="Idle")
        ops = {s: {"op": "KEEP"} for s in WM_SEVEN_SECTIONS}
        ops["Current State"] = {"op": "UPDATE", "content": "Active debugging"}
        result = wm.merge_wm_sections(old, ops)
        assert "Active debugging" in result
        assert "Idle" not in result

    def test_append_to_open_issues(self):
        old = _make_wm(open_issues="- existing issue")
        ops = {s: {"op": "KEEP"} for s in WM_SEVEN_SECTIONS}
        ops["Open Issues"] = {"op": "APPEND", "items": ["new issue found"]}
        result = wm.merge_wm_sections(old, ops)
        assert "existing issue" in result
        assert "new issue found" in result

    def test_missing_section_defaults_to_keep(self):
        old = _make_wm(session_title="Original Title")
        ops = {}
        result = wm.merge_wm_sections(old, ops)
        assert "Original Title" in result

    def test_guard_key_facts_update_accepted_when_no_anchors(self):
        """With trivially small content and no lexical anchors, UPDATE passes
        the consolidation guard — old items are replaced."""
        old = _make_wm(key_facts_and_decisions="- fact A\n- fact B")
        ops = {s: {"op": "KEEP"} for s in WM_SEVEN_SECTIONS}
        ops["Key Facts & Decisions"] = {"op": "UPDATE", "content": "- fact A\n- fact C"}
        result = wm.merge_wm_sections(old, ops)
        assert "fact A" in result
        assert "fact C" in result
        assert "fact B" not in result

    def test_guard_title_drift_blocked(self):
        old = _make_wm(session_title="Database Migration Plan")
        ops = {s: {"op": "KEEP"} for s in WM_SEVEN_SECTIONS}
        ops["Session Title"] = {"op": "UPDATE", "content": "Completely Unrelated Topic"}
        result = wm.merge_wm_sections(old, ops)
        assert "Database Migration Plan" in result
        assert "Completely Unrelated Topic" not in result

    def test_all_seven_sections_present(self):
        old = _make_wm()
        ops = {s: {"op": "KEEP"} for s in WM_SEVEN_SECTIONS}
        result = wm.merge_wm_sections(old, ops)
        for section in WM_SEVEN_SECTIONS:
            assert f"## {section}" in result

    def test_none_ops(self):
        old = _make_wm(session_title="Keep Me")
        result = wm.merge_wm_sections(old, None)
        assert "Keep Me" in result
        for section in WM_SEVEN_SECTIONS:
            assert f"## {section}" in result

    def test_body_subheading_survives_keep_round(self):
        """A ``## `` subheading inside a section body must not become a section."""
        old = _make_wm(current_state="- A")
        ops = {s: {"op": "KEEP"} for s in WM_SEVEN_SECTIONS}
        ops["Current State"] = {"op": "UPDATE", "content": "- A\n## Notes\n- C"}
        first = wm.merge_wm_sections(old, ops)
        assert "## Notes" in first

        keep_ops = {s: {"op": "KEEP"} for s in WM_SEVEN_SECTIONS}
        second = wm.merge_wm_sections(first, keep_ops)
        assert "## Notes" in second
        assert "- C" in second
        parsed = wm.parse_wm_sections(second)
        assert parsed["## Current State"] == "- A\n## Notes\n- C"

    @pytest.mark.parametrize("fence", ["```", "~~~", "````"])
    def test_fenced_canonical_header_survives_keep_round(self, fence):
        """Canonical section headers inside fenced code blocks stay in the body."""
        body = (
            "- Build completed.\n"
            f"{fence}markdown\n"
            "## Open Issues\n"
            "- Example issue\n"
            f"{fence}\n"
            "- Retain this state."
        )
        old = _make_wm(current_state="- Initial", open_issues="- Real issue")
        ops = {s: {"op": "KEEP"} for s in WM_SEVEN_SECTIONS}
        ops["Current State"] = {"op": "UPDATE", "content": body}
        first = wm.merge_wm_sections(old, ops)

        keep_ops = {s: {"op": "KEEP"} for s in WM_SEVEN_SECTIONS}
        second = wm.merge_wm_sections(first, keep_ops)
        parsed = wm.parse_wm_sections(second)
        assert parsed["## Current State"] == body
        assert parsed["## Open Issues"] == "- Real issue"

    def test_inline_backticks_do_not_open_fence(self):
        """A line with closing backticks in its info string is not a code fence."""
        old = _make_wm(current_state="- A", open_issues="- Real issue")
        body = "```inline```\n"
        ops = {s: {"op": "KEEP"} for s in WM_SEVEN_SECTIONS}
        ops["Current State"] = {"op": "UPDATE", "content": body}
        merged = wm.merge_wm_sections(old, ops)
        parsed = wm.parse_wm_sections(merged)
        assert parsed["## Current State"] == "```inline```"
        assert parsed["## Open Issues"] == "- Real issue"

    def test_unclosed_fence_does_not_swallow_following_sections(self):
        """An unclosed fence must not duplicate later canonical sections on KEEP."""
        body = "- Build completed.\n```bash\nmake test"
        old = _make_wm(current_state="- Initial", open_issues="- Real issue")
        ops = {s: {"op": "KEEP"} for s in WM_SEVEN_SECTIONS}
        ops["Current State"] = {"op": "UPDATE", "content": body}
        merged = wm.merge_wm_sections(old, ops)
        keep_ops = {s: {"op": "KEEP"} for s in WM_SEVEN_SECTIONS}
        for _ in range(3):
            merged = wm.merge_wm_sections(merged, keep_ops)
            assert merged.count("## Open Issues") == 1
        parsed = wm.parse_wm_sections(merged)
        assert parsed["## Current State"] == body
        assert parsed["## Open Issues"] == "- Real issue"


# =======================================================================
# _wm_recover_ops_from_raw
# =======================================================================


class TestWmRecoverOpsFromRaw:
    def test_recover_keep_ops(self):
        raw = '"Session Title": {"op": "KEEP"}, "Current State": {"op": "KEEP"}'
        ops = wm.wm_recover_ops_from_raw(raw)
        assert ops["Session Title"] == {"op": "KEEP"}
        assert ops["Current State"] == {"op": "KEEP"}

    def test_recover_update_op(self):
        raw = '"Current State": {"op": "UPDATE", "content": "Now debugging auth"}'
        ops = wm.wm_recover_ops_from_raw(raw)
        assert ops["Current State"]["op"] == "UPDATE"
        assert "debugging auth" in ops["Current State"]["content"]

    def test_recover_append_op(self):
        raw = '"Open Issues": {"op": "APPEND", "items": ["new bug", "another issue"]}'
        ops = wm.wm_recover_ops_from_raw(raw)
        assert ops["Open Issues"]["op"] == "APPEND"
        assert "new bug" in ops["Open Issues"]["items"]
        assert "another issue" in ops["Open Issues"]["items"]

    def test_recover_mixed_ops(self):
        raw = (
            '"Session Title": {"op": "KEEP"}, '
            '"Current State": {"op": "UPDATE", "content": "active"}, '
            '"Open Issues": {"op": "APPEND", "items": ["todo"]}'
        )
        ops = wm.wm_recover_ops_from_raw(raw)
        assert len(ops) == 3
        assert ops["Session Title"]["op"] == "KEEP"
        assert ops["Current State"]["op"] == "UPDATE"
        assert ops["Open Issues"]["op"] == "APPEND"

    def test_empty_input(self):
        assert wm.wm_recover_ops_from_raw("") == {}
        assert wm.wm_recover_ops_from_raw(None) == {}

    def test_partial_recovery(self):
        raw = '"Session Title": {"op": "KEEP"}, garbled content here...'
        ops = wm.wm_recover_ops_from_raw(raw)
        assert "Session Title" in ops
        assert len(ops) >= 1

    def test_truncated_update_content(self):
        raw = (
            '"Session Title": {"op": "KEEP"}, '
            '"Current State": {"op": "UPDATE", "content": "partial content '
        )
        ops = wm.wm_recover_ops_from_raw(raw)
        assert "Session Title" in ops

    def test_escaped_content(self):
        raw = r'"Current State": {"op": "UPDATE", "content": "line1\nline2 with \"quotes\""}'
        ops = wm.wm_recover_ops_from_raw(raw)
        assert ops["Current State"]["op"] == "UPDATE"
        assert "line1" in ops["Current State"]["content"]


# =======================================================================
# _rebuild_pending_tokens (via SessionMeta simulation)
# =======================================================================


class TestRebuildPendingTokens:
    """Cover legacy count math and the real turn-budget append/load lifecycle."""

    def test_no_keep_sums_all(self):
        assert _calc_pending_tokens([100, 200, 300], keep_recent_count=0) == 600

    def test_keep_2_of_5(self):
        assert _calc_pending_tokens([100, 200, 300, 400, 500], keep_recent_count=2) == 600

    def test_keep_more_than_total(self):
        assert _calc_pending_tokens([100, 100, 100], keep_recent_count=10) == 0

    def test_none_tokens_treated_as_zero(self):
        assert _calc_pending_tokens([None, None, None], keep_recent_count=0) == 0

    def test_empty_messages(self):
        assert _calc_pending_tokens([], keep_recent_count=0) == 0

    def test_keep_equals_total(self):
        assert _calc_pending_tokens([100, 200], keep_recent_count=2) == 0

    @pytest.mark.asyncio
    @pytest.mark.parametrize(
        "keep_turns, budget, expected", [(0, 1000, 600), (1, 1000, 0), (1, 400, 200)]
    )
    async def test_turn_budget_pending_tokens_survive_append_and_reload(
        self, keep_turns, budget, expected
    ):
        session = Session(viking_fs=None)
        session._meta = SessionMeta(
            retention_mode="turn_budget",
            keep_recent_count=10,
            keep_recent_turn_count=keep_turns,
            retained_message_token_budget=budget,
        )
        for role, text in [
            ("user", "u" * 400),
            ("assistant", "a" * 800),
            ("assistant", "b" * 1200),
        ]:
            await session.add_message_async(role, [TextPart(text)])
        # A partial turn duplicates its user anchor into the archive, but it is
        # still live and must not be counted as pending a second time.
        assert session._meta.pending_tokens == expected

        # Loading must rebuild the counter from durable messages, not trust a
        # stale persisted value or fall back to the legacy keep_recent_count.
        session._meta.pending_tokens = 9999
        storage = AsyncMock()
        storage.read_file.side_effect = [
            "\n".join(message.to_jsonl() for message in session.messages),
            json.dumps(session._meta.to_dict()),
        ]
        reloaded = Session(viking_fs=storage)
        await reloaded.load()
        assert reloaded._meta.pending_tokens == expected


# =======================================================================
# _is_wm_v2 detection (tests the condition in _generate_archive_summary_async)
# =======================================================================


class TestIsWmV2Detection:
    def _is_wm_v2(self, overview: str) -> bool:
        """Mirror the detection logic from session.py."""
        return bool(overview) and any(f"## {s}" in overview for s in WM_SEVEN_SECTIONS)

    def test_valid_v2(self):
        wm_doc = _make_wm(session_title="Test")
        assert self._is_wm_v2(wm_doc) is True

    def test_legacy_format(self):
        legacy = "Session overview: this is a legacy format with no sections"
        assert self._is_wm_v2(legacy) is False

    def test_empty(self):
        assert self._is_wm_v2("") is False
        assert self._is_wm_v2(None) is False

    def test_partial_sections(self):
        partial = "## Session Title\nSome title\n## Current State\nWorking"
        assert self._is_wm_v2(partial) is True

    def test_wrong_heading_level(self):
        """'### Session Title' contains '## Session Title' as substring -> matches."""
        wrong = "### Session Title\nSome title"
        assert self._is_wm_v2(wrong) is True

    def test_no_section_headers(self):
        no_headers = "Just some plain text without any section headers."
        assert self._is_wm_v2(no_headers) is False


# =======================================================================
# WM_PATH_LIKE_RE
# =======================================================================


class TestWmPathLikeRe:
    def test_python_file(self):
        assert wm._WM_PATH_LIKE_RE.search("src/main.py")

    def test_typescript_file(self):
        assert wm._WM_PATH_LIKE_RE.search("components/App.tsx")

    def test_deep_path(self):
        assert wm._WM_PATH_LIKE_RE.search("openviking/session/session")

    def test_yaml_file(self):
        assert wm._WM_PATH_LIKE_RE.search("config.yaml")

    def test_no_match_plain_word(self):
        assert not wm._WM_PATH_LIKE_RE.search("hello")


# =======================================================================
# pending_tokens defensive clamp
# =======================================================================


class TestPendingTokensClamp:
    """Verify that pending_tokens is always clamped to >= 0."""

    def test_negative_pending_tokens_clamped_on_rebuild(self):
        result = _calc_pending_tokens([], keep_recent_count=0)
        assert result >= 0

    def test_negative_keep_recent_count_treated_as_zero(self):
        result = _calc_pending_tokens([100, 200], keep_recent_count=-5)
        assert result == 300

    def test_from_dict_clamps_negative_pending(self):
        from openviking.session.session import SessionMeta

        data = {"pending_tokens": -100, "keep_recent_count": -5}
        meta = SessionMeta.from_dict(data)
        assert meta.pending_tokens >= 0
        assert meta.keep_recent_count >= 0


# =======================================================================
# APPEND non-string items handling
# =======================================================================


class TestAppendNonStringItems:
    """APPEND items that are not strings should be dropped (not crash)."""

    def test_append_with_mixed_types_keeps_strings(self):
        old_wm = _make_wm(open_issues="- Existing issue")
        ops = {
            "Session Title": {"op": "KEEP"},
            "Current State": {"op": "KEEP"},
            "Task & Goals": {"op": "KEEP"},
            "Key Facts & Decisions": {"op": "KEEP"},
            "Files & Context": {"op": "KEEP"},
            "Errors & Corrections": {"op": "KEEP"},
            "Open Issues": {"op": "APPEND", "items": ["valid item", 42, None, {"bad": True}]},
        }
        merged = wm.merge_wm_sections(old_wm, ops)
        assert "valid item" in merged
        assert "Existing issue" in merged
        assert "42" not in merged

    def test_append_with_empty_items(self):
        old_wm = _make_wm(open_issues="- Existing issue")
        ops = {
            "Session Title": {"op": "KEEP"},
            "Current State": {"op": "KEEP"},
            "Task & Goals": {"op": "KEEP"},
            "Key Facts & Decisions": {"op": "KEEP"},
            "Files & Context": {"op": "KEEP"},
            "Errors & Corrections": {"op": "KEEP"},
            "Open Issues": {"op": "APPEND", "items": []},
        }
        merged = wm.merge_wm_sections(old_wm, ops)
        assert "Existing issue" in merged


# =======================================================================
# _merge_wm_sections edge cases
# =======================================================================


class TestMergeWmSectionsEdgeCases:
    def test_missing_ops_default_to_keep(self):
        old_wm = _make_wm(
            session_title="Original Title",
            current_state="Running",
        )
        merged = wm.merge_wm_sections(old_wm, {})
        assert "Original Title" in merged
        assert "Running" in merged

    def test_unknown_op_defaults_to_keep(self):
        old_wm = _make_wm(current_state="Running")
        ops = {
            "Session Title": {"op": "KEEP"},
            "Current State": {"op": "UNKNOWN_OP"},
            "Task & Goals": {"op": "KEEP"},
            "Key Facts & Decisions": {"op": "KEEP"},
            "Files & Context": {"op": "KEEP"},
            "Errors & Corrections": {"op": "KEEP"},
            "Open Issues": {"op": "KEEP"},
        }
        merged = wm.merge_wm_sections(old_wm, ops)
        assert "Running" in merged

    def test_all_sections_update(self):
        old_wm = _make_wm(
            session_title="Old Title",
            current_state="Old State",
        )
        ops = {
            "Session Title": {"op": "UPDATE", "content": "Old Title (updated)"},
            "Current State": {"op": "UPDATE", "content": "New State"},
            "Task & Goals": {"op": "UPDATE", "content": "New Goals"},
            "Key Facts & Decisions": {"op": "UPDATE", "content": "- New fact"},
            "Files & Context": {"op": "UPDATE", "content": "- new/file.py"},
            "Errors & Corrections": {"op": "KEEP"},
            "Open Issues": {"op": "UPDATE", "content": "- New issue"},
        }
        merged = wm.merge_wm_sections(old_wm, ops)
        assert "New State" in merged
        assert "New Goals" in merged


# -----------------------------------------------------------------------
# _format_message_for_wm
# -----------------------------------------------------------------------


def _msg(role, parts):
    """Convenience builder for a Message with an auto-id."""
    return Message(id="test-msg", role=role, parts=parts)


class TestFormatMessageForWm:
    """Tests for wm.format_message_for_wm."""

    def test_text_only(self):
        m = _msg("user", [TextPart(text="Hello world")])
        result = wm.format_message_for_wm(m)
        assert result == "[user]: Hello world"

    def test_tool_part_included(self):
        m = _msg(
            "assistant",
            [
                ToolPart(
                    tool_name="search", tool_status="completed", tool_output="found 3 results"
                ),
            ],
        )
        result = wm.format_message_for_wm(m)
        assert "[tool:search (completed)]" in result
        assert "found 3 results" in result
        assert result.startswith("[assistant]:")

    def test_tool_inline_image_base64_redacted(self):
        image_data = "A" * 50_000
        output = (
            'before {"image_url":{"url":"data:image/png;base64,'
            + image_data
            + '"},"b64_json":"'
            + image_data
            + '"} after'
        )
        m = _msg(
            "assistant",
            [ToolPart(tool_name="view_image", tool_status="completed", tool_output=output)],
        )

        result = wm.format_message_for_wm(m)

        assert "before" in result
        assert "after" in result
        assert "mime=image/png" in result
        assert result.count("base64_chars=50000") == 2
        assert image_data not in result

    def test_malformed_inline_image_data_url_is_not_redacted(self):
        malformed = "data:image/png" + ";param" * 1_024 + ";notbase64,"
        m = _msg(
            "assistant",
            [ToolPart(tool_name="view_image", tool_status="completed", tool_output=malformed)],
        )

        result = wm.format_message_for_wm(m)

        assert malformed in result
        assert "inline image omitted" not in result

    def test_context_part_included(self):
        m = _msg(
            "assistant",
            [
                ContextPart(abstract="Summary of prior session"),
            ],
        )
        result = wm.format_message_for_wm(m)
        assert "[context] Summary of prior session" in result

    def test_mixed_parts(self):
        m = _msg(
            "assistant",
            [
                TextPart(text="Let me check."),
                ToolPart(
                    tool_name="read_file",
                    tool_status="completed",
                    tool_output="/path/to/file content here",
                ),
                TextPart(text="Done reading."),
            ],
        )
        result = wm.format_message_for_wm(m)
        lines = result.split("\n")
        assert lines[0] == "[assistant]: Let me check."
        assert "[tool:read_file (completed)]" in lines[1]
        assert "Done reading." in lines[2]

    def test_empty_parts(self):
        m = _msg("user", [])
        result = wm.format_message_for_wm(m)
        assert "(no content)" in result

    def test_whitespace_only_text_skipped(self):
        m = _msg("user", [TextPart(text="   ")])
        result = wm.format_message_for_wm(m)
        assert "(no content)" in result

    def test_tool_with_empty_output(self):
        m = _msg(
            "assistant",
            [
                ToolPart(tool_name="delete", tool_status="completed", tool_output=""),
            ],
        )
        result = wm.format_message_for_wm(m)
        assert "[tool:delete (completed)]" in result

    def test_tool_default_status(self):
        m = _msg(
            "assistant",
            [
                ToolPart(tool_name="run", tool_output="ok"),
            ],
        )
        result = wm.format_message_for_wm(m)
        assert "(pending)" in result


@pytest.mark.asyncio
async def test_hydrated_extraction_output_redacts_inline_images():
    image_data = "A" * 50_000
    original = _msg(
        "assistant",
        [
            ToolPart(
                tool_name="view_image",
                tool_output="externalized preview",
                tool_output_ref="viking://user/test/sessions/test/tool-results/result-1",
                tool_output_truncated=True,
            )
        ],
    )

    class Store:
        async def read(self, _tool_result_id, **_kwargs):
            return {"content": f"before data:image/png;base64,{image_data} after"}

    from openviking.session.tool_output_externalizer import ToolOutputExternalizer

    externalizer = ToolOutputExternalizer(
        viking_fs=object(),
        session_uri="viking://user/test/sessions/test",
        session_id="test",
        ctx=None,
    )
    externalizer.tool_result_store = lambda: Store()

    hydrated = await externalizer.hydrate_for_extraction([original])

    assert original.parts[0].tool_output == "externalized preview"
    assert image_data not in hydrated[0].parts[0].tool_output
    assert "base64_chars=50000" in hydrated[0].parts[0].tool_output
