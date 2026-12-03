# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Tests for the lexical recall fallback used by find()."""

from unittest.mock import AsyncMock, MagicMock

import pytest

from openviking.retrieve.lexical_recall import (
    LEXICAL_BODY_HIT_SCORE,
    LEXICAL_MATCH_REASON,
    LEXICAL_NAME_HIT_SCORE,
    LEXICAL_TRIGGER_SCORE,
    glob_pattern,
    score_for_hit,
    symbolic_terms,
)


class TestSymbolicTerms:
    """A query is only worth a lexical pass when it carries symbolic tokens."""

    def test_path_is_symbolic(self):
        assert symbolic_terms("dauto/core/server/static") == ["dauto/core/server/static"]

    def test_filename_is_symbolic(self):
        assert symbolic_terms("terminals.js") == ["terminals.js"]

    def test_underscore_identifier_is_symbolic(self):
        assert symbolic_terms("quote_excel_export") == ["quote_excel_export"]

    def test_hash_is_symbolic(self):
        assert symbolic_terms("d92523325096") == ["d92523325096"]

    def test_backticked_token_is_unwrapped(self):
        assert symbolic_terms("看看 `terminals.js`") == ["terminals.js"]

    def test_natural_language_has_no_terms(self):
        """A pure prose query must not trigger the fallback."""
        assert symbolic_terms("严老师的周报格式要求") == []

    def test_bare_ascii_word_is_not_symbolic(self):
        """Technical nouns carry semantic signal; they are not lexical tokens.

        Regression: treating any unspaced ASCII word of six or more letters as
        symbolic made "Python 的 asyncio 事件循环原理" run a lexical pass, which
        returned an unrelated file at the body-hit score band.
        """
        assert symbolic_terms("Python 的 asyncio 事件循环原理") == []
        assert symbolic_terms("Kubernetes 的 Pod 调度策略") == []

    def test_short_ascii_token_is_ignored(self):
        assert symbolic_terms("api") == []

    def test_mixed_query_keeps_only_symbolic_part(self):
        assert symbolic_terms("报价单导出 Excel 怎么做的 fde_v2_quote_export") == [
            "fde_v2_quote_export"
        ]

    def test_term_count_is_capped(self):
        query = "a_path_1 b_path_2 c_path_3 d_path_4"
        assert len(symbolic_terms(query)) == 3

    def test_empty_query(self):
        assert symbolic_terms("") == []


class TestGlobPattern:
    def test_plain_token(self):
        assert glob_pattern("terminals.js") == "**/*terminals.js*"

    def test_metacharacters_are_escaped(self):
        """A token containing glob syntax must match literally."""
        pattern = glob_pattern("a*b")
        assert pattern.startswith("**/*")
        assert "[*]" in pattern
        assert "?" not in pattern


class TestScoreBands:
    def test_name_hit_sits_above_semantic_noise(self):
        assert LEXICAL_NAME_HIT_SCORE > LEXICAL_TRIGGER_SCORE

    def test_body_hit_stays_below_a_correct_semantic_hit(self):
        """A passing mention must not outrank the record actually about the term."""
        assert LEXICAL_BODY_HIT_SCORE < 0.92

    def test_body_hit_still_clears_wrong_neighbours(self):
        assert LEXICAL_BODY_HIT_SCORE > 0.78

    def test_score_for_hit(self):
        assert score_for_hit(True) == LEXICAL_NAME_HIT_SCORE
        assert score_for_hit(False) == LEXICAL_BODY_HIT_SCORE


class _Hit:
    def __init__(self, uri: str, score: float):
        self.uri = uri
        self.score = score
        self.match_reason = ""


def _semantic_host(results):
    """Minimal stand-in for VikingFS exposing what _augment_with_lexical needs."""
    from openviking.storage.viking_fs._semantic import _SemanticMixin

    host = MagicMock()
    host._lexical_hits = AsyncMock(return_value=results)
    host._get_vector_store = MagicMock(return_value=None)
    host.retrieval_config = MagicMock(lexical_fallback_enabled=True)
    return host, _SemanticMixin._augment_with_lexical


class TestAugmentWithLexical:
    @pytest.mark.asyncio
    async def test_strong_semantic_result_is_untouched(self):
        """A convincing vector hit keeps the exact upstream path."""
        host, augment = _semantic_host([])
        existing = _Hit("viking://memories/about.md", 0.93)
        result = MagicMock(matched_contexts=[existing])

        out = await augment(
            host,
            query="terminals.js",
            result=result,
            retrieval_targets=MagicMock(target_directories=["viking://memories"]),
            ctx=MagicMock(),
            limit=5,
        )

        assert out is result
        host._lexical_hits.assert_not_awaited()

    @pytest.mark.asyncio
    async def test_prose_query_never_runs_lexical(self):
        host, augment = _semantic_host([])
        result = MagicMock(matched_contexts=[_Hit("viking://memories/a.md", 0.4)])

        await augment(
            host,
            query="严老师的周报格式要求",
            result=result,
            retrieval_targets=MagicMock(target_directories=["viking://memories"]),
            ctx=MagicMock(),
            limit=5,
        )

        host._lexical_hits.assert_not_awaited()

    @pytest.mark.asyncio
    async def test_existing_hit_is_promoted_not_duplicated(self):
        """The weak vector hit for the same uri is rescored in place."""
        existing = _Hit("viking://memories/quote_excel_export.md", 0.83)
        result = MagicMock(matched_contexts=[existing])
        host, augment = _semantic_host([("viking://memories/quote_excel_export.md", 0.96)])

        out = await augment(
            host,
            query="quote_excel_export",
            result=result,
            retrieval_targets=MagicMock(target_directories=["viking://memories"]),
            ctx=MagicMock(),
            limit=5,
        )

        assert out.matched_contexts == [existing]
        assert existing.score == LEXICAL_NAME_HIT_SCORE
        assert existing.match_reason == LEXICAL_MATCH_REASON

    @pytest.mark.asyncio
    async def test_disabled_by_config(self):
        """lexical_fallback_enabled=false keeps find() on the vector path."""
        host, augment = _semantic_host([])
        host.retrieval_config = MagicMock(lexical_fallback_enabled=False)
        result = MagicMock(matched_contexts=[_Hit("viking://memories/a.md", 0.3)])

        out = await augment(
            host,
            query="terminals.js",
            result=result,
            retrieval_targets=MagicMock(target_directories=["viking://memories"]),
            ctx=MagicMock(),
            limit=5,
        )

        assert out is result
        host._lexical_hits.assert_not_awaited()

class TestSessionRowsExcluded:
    """Session transcripts are hidden by the vector pass; the lexical pass must agree.

    `HierarchicalRetriever.retrieve` merges a `must_not` scope on the canonical
    session root before top-k. Without the same exclusion here, the lexical arm
    resurrects precisely the rows that pass exists to hide.
    """

    SESSION_URI = "viking://user/default/sessions/s1/messages.jsonl"
    MEMORY_URI = "viking://user/default/memories/events/note.md"

    @staticmethod
    def _mixin():
        from openviking.storage.viking_fs._semantic import _SemanticMixin

        return _SemanticMixin

    @pytest.mark.asyncio
    async def test_glob_hits_drop_session_rows(self):
        host = MagicMock()
        host.glob = AsyncMock(
            return_value={"matches": [{"uri": self.SESSION_URI}, {"uri": self.MEMORY_URI}]}
        )
        per_uri = {}

        await self._mixin()._collect_glob_hits(
            host, "note.md", "viking://user/default/memories", MagicMock(), 5, per_uri
        )

        assert self.SESSION_URI not in per_uri
        assert self.MEMORY_URI in per_uri

    @pytest.mark.asyncio
    async def test_grep_hits_drop_session_rows(self):
        host = MagicMock()
        host.grep = AsyncMock(
            return_value={"matches": [{"uri": self.SESSION_URI}, {"uri": self.MEMORY_URI}]}
        )
        per_uri = {}

        await self._mixin()._collect_grep_hits(
            host, "note.md", "viking://user/default/memories", MagicMock(), 5, per_uri
        )

        assert self.SESSION_URI not in per_uri
        assert self.MEMORY_URI in per_uri
