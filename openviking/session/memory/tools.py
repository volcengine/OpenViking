# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""
Memory tools - encapsulate VikingFS read operations for ReAct loop.

Reference: bot/vikingbot/agent/tools/base.py design pattern
"""

import json
import re
from abc import ABC, abstractmethod
from typing import TYPE_CHECKING, Any, Dict, List, Optional, Union

from openviking.core.uri_validation import validate_request_viking_uri
from openviking.session.memory.utils import add_line_numbers, line_count, slice_content_lines
from openviking.session.memory.utils.memory_file_utils import MemoryFileUtils, _serialize_datetime
from openviking.session.memory.utils.uri import render_template
from openviking.storage.abstract_overview import parse_abstract_overview
from openviking.storage.expr import And, Eq
from openviking.storage.internal_names import (
    MULTIWRITE_EXACT_LOCK_FILE_PREFIX,
    MULTIWRITE_PATH_LOCK_FILE,
)
from openviking.telemetry import tracer
from openviking.utils.tags import normalize_search_tags
from openviking.utils.token_estimation import estimate_text_tokens
from openviking_cli.exceptions import NotFoundError
from openviking_cli.utils import get_logger

if TYPE_CHECKING:
    from openviking.server.identity import RequestContext, ToolContext
    from openviking.session.memory.dataclass import MemoryTypeSchema

logger = get_logger(__name__)

_LLM_HIDDEN_MEMORY_FIELDS = {
    "source_extraction_id",
    "source_extraction_ids",
    "last_update_trace_id",
}

_DIRECTORY_LIST_MAX_ENTRIES = 512


async def list_memory_directory_entries(ctx: "ToolContext", uri: str) -> dict[str, Any]:
    """Return a bounded list of visible direct children."""
    rows = await ctx.viking_fs.ls(
        uri,
        include_abstract=False,
        include_overview=False,
        node_limit=_DIRECTORY_LIST_MAX_ENTRIES + 1,
        sort_by="name",
        ctx=ctx.request_ctx,
        offset=0,
    )
    entries = []
    for entry in rows[:_DIRECTORY_LIST_MAX_ENTRIES]:
        name = entry.get("name", "")
        entry_uri = entry.get("uri", "").rstrip("/")
        if (
            name
            and not name.startswith(".")
            and entry.get("access") not in {"denied", "container"}
            and entry_uri.rpartition("/") == (uri, "/", name)
        ):
            entries.append({"name": name, "uri": entry_uri, "isDir": bool(entry.get("isDir"))})
    return {"entries": entries, "truncated": len(rows) > _DIRECTORY_LIST_MAX_ENTRIES}


async def memory_directory_entries(fs, uri: str, ctx: "RequestContext") -> dict[str, bool]:
    # A browseable listing can omit ACL-filtered, hidden or internal files.
    # The caller has authorized the directory, and each card is authorized on use.
    entries = await fs._ls_entries(fs._uri_to_path(uri, ctx=ctx), filter_internal=False, ctx=ctx)
    return {
        entry["name"]: bool(fs._normalize_ls_entry(dict(entry)).get("isDir"))
        for entry in entries
        if entry["name"] != MULTIWRITE_PATH_LOCK_FILE
        and not entry["name"].startswith(MULTIWRITE_EXACT_LOCK_FILE_PREFIX)
    }


async def discardable_memory_directory_file(
    fs, uri: str, name: str, schema: "MemoryTypeSchema", ctx: "RequestContext"
) -> bool:
    if name not in {".abstract.md", ".overview.md", ".relations.json"}:
        return False
    raw = await fs.read_file(uri, ctx=ctx)
    if not raw.strip():
        return True
    if name == ".relations.json":
        return json.loads(raw) in ([], {})
    document = parse_abstract_overview(raw)
    generated_by = document.metadata.get("generated_by", {})
    if document.legacy:
        return False
    generated_by_semantics = generated_by.get("component") == "SemanticProcessor"
    if document.is_manual_abstract:
        if name != ".abstract.md" or not generated_by_semantics or not schema.abstract_template:
            return False
        # The semantic processor also marks memory template presets as manual.
        # Keep any edit to that preset and only discard the reproducible text.
        category = uri.rsplit("/", 2)[1]
        preset = render_template(
            schema.abstract_template,
            {
                "memory_type": schema.memory_type,
                "directory_name": category,
                "subdirectory": category,
            },
        ).strip()
        return bool(preset) and document.body.strip() == preset
    return generated_by_semantics or generated_by == (
        {"component": "MemoryUpdater", "trigger": "memory_update"}
    )


async def memory_search_tags(store, uri: str, ctx: "RequestContext") -> list[str]:
    if store is None:
        return []
    records, cursor = await store.scroll(
        filter=And([Eq("uri", uri), Eq("level", 2)]),
        limit=2,
        output_fields=["search_tags"],
        ctx=ctx,
    )
    if len(records) > 1 or cursor is not None:
        raise ValueError("Multiple detail index records for one memory file")
    return (
        normalize_search_tags(records[0].get("search_tags"), discard_invalid=True)
        if records
        else []
    )


def memory_maintenance_notice(
    content: str, *, review_after_tokens: int | None = None
) -> Optional[Dict[str, Any]]:
    """Return maintenance metadata only when a memory exceeds the soft size threshold."""
    if review_after_tokens is None:
        from openviking_cli.utils.config import get_openviking_config

        review_after_tokens = get_openviking_config().memory.maintenance_review_tokens
    estimated_tokens = estimate_text_tokens(content)
    if estimated_tokens <= review_after_tokens:
        return None
    guidance = (
        f"This memory is estimated at {estimated_tokens:,} tokens, above the "
        f"{review_after_tokens:,}-token readability target, so maintenance is required: do not "
        "leave it as one broad oversized memory. Preserve every distinct valid fact exactly once. "
        "For a topic-keyed collection such as preferences, split different behavioral choice "
        "dimensions into focused same-type memories. For an identity-keyed collection such as "
        "entities, never invent multiple identities for one object; split only if distinct "
        "identities were mixed. Compact only duplicate wording, never concrete facts. Aim for the "
        f"{review_after_tokens:,}-token target, but fact integrity takes priority. Delete or replace "
        "the oversized source only after every fact has one clear destination."
    )
    return {
        "maintenance_required": True,
        "guidance": guidance,
    }


def optimize_search_result(result: Any, limit: int = 10) -> Any:
    """优化搜索结果以减少 Token 消耗，并过滤掉抽象文件。"""
    if isinstance(result, dict) and "error" in result:
        return {"error": extract_error_summary(result["error"])}
    if isinstance(result, dict) and "memories" in result:
        filtered = [
            item
            for item in result["memories"]
            if not (
                item.get("uri", "").endswith(".abstract.md")
                or item.get("uri", "").endswith(".overview.md")
            )
        ]
        return [{"uri": item["uri"], "score": item["score"]} for item in filtered[:limit]]
    return []


def optimize_tool_result(tool_name: str, result: Any) -> Any:
    """优化工具结果以减少 Token 消耗。"""
    if isinstance(result, dict) and "error" in result:
        return {"error": extract_error_summary(result["error"])}
    if tool_name == "search" and isinstance(result, dict) and "memories" in result:
        return optimize_search_result(result)
    # 对 read 工具返回的 dict，如果包含 content 字段，则截断 content
    if tool_name == "read" and isinstance(result, dict) and "content" in result:
        result = result.copy()
        result["content"] = MemoryFileUtils.truncate_content(result["content"])
    return result


def extract_error_summary(error: str) -> str:
    if "File not found" in error:
        return "File not found"
    if "Permission denied" in error:
        return "Permission denied"
    if "Timeout" in error:
        return "Timeout"
    return error[:50]


def add_tool_call_pair_to_messages(
    messages: List[Dict[str, Any]],
    call_id: Union[str, int],
    tool_name: str,
    params: Dict[str, Any],
    result: Any,
) -> None:
    """Add a tool call pair with optimized format to save tokens."""
    messages.append(
        {
            "role": "user",
            "content": json.dumps(
                {"tool_call_name": tool_name, "args": params, "result": result},
                ensure_ascii=False,
                default=_serialize_datetime,
            ),
        }
    )


class MemoryTool(ABC):
    """
    Abstract base class for memory tools.

    Similar to bot/vikingbot/agent/tools/base.py Tool,
    but simplified for memory module's internal use.
    """

    @property
    @abstractmethod
    def name(self) -> str:
        """Tool name used in function calls."""
        pass

    @property
    @abstractmethod
    def description(self) -> str:
        """Description of what the tool does."""
        pass

    @property
    @abstractmethod
    def parameters(self) -> Dict[str, Any]:
        """JSON Schema for tool parameters."""
        pass

    @abstractmethod
    async def execute(
        self,
        ctx: Optional["ToolContext"],
        **kwargs: Any,
    ) -> Any:
        """
        Execute the tool with given parameters.

        Args:
            ctx: Tool context (contains viking_fs)
            **kwargs: Tool-specific parameters

        Returns:
            Result of the tool execution (can be dict, list, string, etc.)
        """
        pass

    def to_schema(self) -> Dict[str, Any]:
        """Convert tool to OpenAI function schema format."""
        return {
            "type": "function",
            "function": {
                "name": self.name,
                "description": self.description,
                "parameters": self.parameters,
            },
        }


class MemoryReadTool(MemoryTool):
    """Tool to read single memory file."""

    @property
    def name(self) -> str:
        return "read"

    @property
    def description(self) -> str:
        return "Read single file"

    @property
    def parameters(self) -> Dict[str, Any]:
        return {
            "type": "object",
            "properties": {
                "uri": {
                    "type": "string",
                    "description": (
                        "Memory URI to read. e.g., current user: "
                        "'viking://~/memories/profile.md'"
                    ),
                },
                "offset": {
                    "type": "integer",
                    "description": "Starting line number to read from (0-indexed)",
                    "default": 0,
                    "minimum": 0,
                },
                "limit": {
                    "type": "integer",
                    "description": "Number of lines to read. -1 means read to end",
                    "default": -1,
                    "minimum": -1,
                },
            },
            "required": ["uri"],
        }

    async def execute(
        self,
        ctx: Optional["ToolContext"],
        **kwargs: Any,
    ) -> Any:
        uri = kwargs.get("uri", "")
        offset = kwargs.get("offset", 0)
        limit = kwargs.get("limit", -1)
        try:
            uri = validate_request_viking_uri(uri, ctx.request_ctx)
            content = await ctx.viking_fs.read_file(
                uri,
                ctx=ctx.request_ctx,
            )
            # Parse MEMORY_FIELDS from comment and return dict directly
            mf = MemoryFileUtils.read(content, uri=uri)
            ctx.read_file_contents[uri] = mf
            # Remove links/backlinks from LLM-visible output (not needed for extraction)
            llm_result = mf.to_metadata()
            llm_result.pop("links", None)
            llm_result.pop("backlinks", None)
            for hidden_field in _LLM_HIDDEN_MEMORY_FIELDS:
                llm_result.pop(hidden_field, None)
            # Annotate with page_id for link extraction
            if ctx and ctx.page_id_map:
                page_id = ctx.page_id_map.get_page_id(uri)
                if page_id is not None:
                    llm_result["page_id"] = page_id
            plain_content = mf.plain_content() or ""
            maintenance_notice = memory_maintenance_notice(plain_content)
            if maintenance_notice is not None:
                llm_result["memory_maintenance_notice"] = maintenance_notice
            visible_content = slice_content_lines(plain_content, offset=offset, limit=limit)
            if visible_content:
                llm_result["content"] = add_line_numbers(visible_content, start_line=offset + 1)
            elif line_count(plain_content) == 0:
                llm_result["content"] = (
                    "<system-reminder>Warning: the file exists but the contents are empty.</system-reminder>"
                )
            else:
                llm_result["content"] = (
                    "<system-reminder>Warning: the file exists but is shorter than the provided "
                    f"offset ({offset + 1}). The file has {line_count(plain_content)} lines.</system-reminder>"
                )
            return llm_result
        except NotFoundError as e:
            return {"error": str(e)}
        except Exception as e:
            tracer.error(f"Failed to execute read: {e}")
            return {"error": str(e)}


class MemorySearchTool(MemoryTool):
    """Tool to perform semantic search."""

    @property
    def name(self) -> str:
        return "search"

    @property
    def description(self) -> str:
        return "Semantic search with session context"

    @property
    def parameters(self) -> Dict[str, Any]:
        return {
            "type": "object",
            "properties": {
                "query": {
                    "type": "string",
                    "description": "Search query text",
                },
                "limit": {
                    "type": "integer",
                    "description": "Maximum results to return, default 10",
                    "default": 10,
                },
            },
            "required": ["query"],
        }

    async def execute(
        self,
        ctx: Optional["ToolContext"],
        **kwargs: Any,
    ) -> Any:
        try:
            query = kwargs.get("query", "")
            # Get target_uri from ctx.default_search_uris
            target_uri = ""
            if ctx.default_search_uris:
                target_uri = ctx.default_search_uris
            limit = kwargs.get("limit", 10)
            request_ctx = ctx.request_ctx if ctx else None
            # 多搜索 10 个，过滤抽象文件后再截断
            search_result = await ctx.viking_fs.search(
                query,
                target_uri=target_uri,
                limit=limit + 10,
                ctx=request_ctx,
            )
            result_dict = search_result.to_dict()
            memories = result_dict.get("memories") or []
            if memories:
                return optimize_search_result(result_dict, limit=limit)
            # Semantic recall returned nothing. Before reporting an empty
            # result, retry with a literal grep so that an embedding/index gap
            # does not masquerade as "no matching content". The query is
            # regex-escaped so it matches as a literal substring; case-
            # insensitive covers any residual case mismatch. grep returns
            # {line, uri, content} matches — project onto the {uri, score}
            # memory shape so optimize_search_result can filter/limit uniformly.
            if query:
                try:
                    grep_result = await ctx.viking_fs.grep(
                        target_uri,
                        pattern=re.escape(query),
                        case_insensitive=True,
                        node_limit=limit + 10,
                        ctx=request_ctx,
                    )
                except Exception as grep_err:
                    tracer.error(f"search grep fallback failed: {grep_err}")
                    grep_result = {"matches": []}
                grep_memories = [
                    {
                        "uri": m.get("uri", ""),
                        "score": 0.0,
                        "line": m.get("line", 0),
                        "content": m.get("content", ""),
                    }
                    for m in (grep_result.get("matches") or [])
                    if m.get("uri")
                ]
                if grep_memories:
                    result_dict = {"memories": grep_memories}
            return optimize_search_result(result_dict, limit=limit)
        except Exception as e:
            tracer.error(f"Failed to execute search: {e}")
            return {"error": str(e)}


def _format_size(size_bytes: int) -> str:
    """Format size in bytes to human readable format."""
    if size_bytes >= 1024 * 1024:
        return f"{size_bytes / (1024 * 1024):.1f}M"
    elif size_bytes >= 1024:
        return f"{size_bytes / 1024:.1f}K"
    else:
        return f"{size_bytes}B"


class MemoryLsTool(MemoryTool):
    """Tool to list directory contents."""

    # Cap on recursive listing so a huge directory cannot flood the context.
    _RECURSIVE_NODE_LIMIT = 500

    @property
    def name(self) -> str:
        return "ls"

    @property
    def description(self) -> str:
        return (
            "List directory content. Pass recursive=true to include files in "
            "subdirectories (returns 'relative/path size' per line)."
        )

    @property
    def parameters(self) -> Dict[str, Any]:
        return {
            "type": "object",
            "properties": {
                "uri": {
                    "type": "string",
                    "description": (
                        "Directory URI to list. e.g., current user: "
                        "'viking://~/memories'"
                    ),
                },
                "recursive": {
                    "type": "boolean",
                    "description": (
                        "List files in all subdirectories with relative paths. "
                        "Use this for memory directories organized into subfolders."
                    ),
                    "default": False,
                },
            },
            "required": ["uri"],
        }

    async def execute(
        self,
        ctx: Optional["ToolContext"],
        **kwargs: Any,
    ) -> Any:
        try:
            uri = validate_request_viking_uri(kwargs.get("uri", ""), ctx.request_ctx)
            if kwargs.get("recursive"):
                return await self._execute_recursive(ctx, uri)
            entries = await ctx.viking_fs.ls(
                uri,
                output="agent",
                abs_limit=256,
                show_all_hidden=False,
                node_limit=1000,
                ctx=ctx.request_ctx,
            )
            # Format: filename size (e.g., "file.md 1.2K"). Directories are
            # surfaced with a trailing slash so a subfoldered directory does not
            # look empty; the model can ls into them or use recursive=true.
            result_lines = []
            for e in entries:
                name = e.get("name", "")
                if not name:
                    entry_uri = e.get("uri", "")
                    name = entry_uri.rsplit("/", 1)[-1] if "/" in entry_uri else entry_uri
                if e.get("isDir", False):
                    result_lines.append(f"{name}/")
                else:
                    result_lines.append(f"{name} {_format_size(e.get('size', 0))}")
            if not result_lines:
                return "Directory is empty. You can write new files to create memory content."
            return "\n".join(result_lines)
        except Exception as e:
            tracer.info(f"Failed to execute ls: {e}")
            return {"error": str(e)}

    async def _execute_recursive(self, ctx: Optional["ToolContext"], uri: str) -> Any:
        base = uri.rstrip("/")
        result = await ctx.viking_fs.glob(
            "**/*",
            uri=base,
            node_limit=self._RECURSIVE_NODE_LIMIT + 1,
            extra_fields=[],
            ctx=ctx.request_ctx,
        )
        entries = result.get("matches", []) if isinstance(result, dict) else []
        lines: list[str] = []
        for e in entries:
            if not isinstance(e, dict) or e.get("isDir", False):
                continue
            entry_uri = str(e.get("uri", ""))
            name = entry_uri.rsplit("/", 1)[-1] if "/" in entry_uri else entry_uri
            if name in {".overview.md", ".abstract.md"}:
                continue
            rel = entry_uri[len(base) + 1 :] if entry_uri.startswith(base + "/") else name
            lines.append(f"{rel} {_format_size(e.get('size', 0))}")
        if not lines:
            return "Directory is empty. You can write new files to create memory content."
        truncated = len(lines) > self._RECURSIVE_NODE_LIMIT
        lines = lines[: self._RECURSIVE_NODE_LIMIT]
        text = "\n".join(lines)
        if truncated:
            text += (
                f"\n... (listing truncated at {self._RECURSIVE_NODE_LIMIT} files; "
                "use ls on a subdirectory or search to narrow down)"
            )
        return text


# Tool registry
MEMORY_TOOLS_REGISTRY: Dict[str, MemoryTool] = {}


def register_tool(tool: MemoryTool) -> None:
    """Register a memory tool."""
    MEMORY_TOOLS_REGISTRY[tool.name] = tool


def get_tool(name: str) -> Optional[MemoryTool]:
    """Get a memory tool by name."""
    return MEMORY_TOOLS_REGISTRY.get(name)


# Register default tools
register_tool(MemoryReadTool())
register_tool(MemorySearchTool())
register_tool(MemoryLsTool())
