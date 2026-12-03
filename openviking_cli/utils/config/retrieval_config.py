# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0

from pydantic import BaseModel, Field


class RetrievalConfig(BaseModel):
    """Configuration for query planning and context assembly."""

    recall_intent_timeout_s: float = Field(
        default=5.0,
        gt=0.0,
        description="Timeout in seconds for session intent analysis and context query expansion.",
    )
    recall_rewrite_timeout_s: float = Field(
        default=30.0,
        gt=0.0,
        description="Timeout in seconds for optional context digest rewriting.",
    )
    enable_intent: bool = Field(
        default=True,
        description=(
            "Whether search() loads session context and runs LLM intent analysis / query "
            "planning when session_id is present. false skips session load, "
            "get_context_for_search, and IntentAnalyzer — searches with the raw query only "
            "(same path as no-session search)."
        ),
    )
    apply_rerank_to_context: bool = Field(
        default=False,
        description=(
            "Whether search(mode='context') reranks its merged candidates with the configured "
            "rerank model before quota allocation and budgeting. Needs a usable rerank "
            "config; false keeps context mode on vector scores."
        ),
    )
    lexical_fallback_enabled: bool = Field(
        default=True,
        description=(
            "Whether find() adds a lexical pass when the best semantic hit is weak. The local "
            "vector backend has no keyword index, so queries made of symbols (a path, a "
            "filename, a command, a commit hash) come back with unrelated neighbours; below "
            "the trigger score the same query also runs against filenames (glob) and file "
            "bodies (grep), and the exact matches are merged into the result. false keeps "
            "find() on the vector path only."
        ),
    )
