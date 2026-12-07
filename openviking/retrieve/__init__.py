"""
Retrieval module for OpenViking.

Provides global context retrieval with optional intent analysis and reranking.
"""

from openviking.retrieve.hierarchical_retriever import HierarchicalRetriever
from openviking.retrieve.intent_analyzer import IntentAnalyzer
from openviking_cli.retrieve.types import (
    ContextType,
    FindResult,
    MatchedContext,
    QueryPlan,
    QueryResult,
    TypedQuery,
)

__all__ = [
    # Types
    "ContextType",
    "TypedQuery",
    "QueryPlan",
    "MatchedContext",
    "QueryResult",
    "FindResult",
    # Retriever
    "HierarchicalRetriever",
    "IntentAnalyzer",
]
