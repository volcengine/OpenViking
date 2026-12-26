# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""
Simplified ReAct orchestrator for memory updates - single LLM call with tool use.

Reference: bot/vikingbot/agent/loop.py AgentLoop structure
"""

import asyncio
import hashlib
import json
import re
import threading
from collections import OrderedDict
from dataclasses import dataclass, field
from typing import Any, Dict, List, Optional, Tuple

from openviking.models.vlm.base import ToolCall, VLMBase
from openviking.observability.log_safety import safe_uri_for_log, short_hash
from openviking.server.error_mapping import is_not_found_error
from openviking.server.identity import RequestContext
from openviking.session.memory.agent_file import is_static_agent_memory
from openviking.session.memory.dataclass import (
    DeleteId,
    DirectoryOperation,
    MemoryFile,
    MemoryOperationSkip,
    MemoryOperationSkipCode,
    MemoryTypeSchema,
    ResolvedOperation,
    ResolvedOperations,
    StoredLink,
    WikiLink,
)
from openviking.session.memory.extraction_output_protocol import (
    ExtractionOutputContext,
    ExtractionOutputProtocol,
    create_extraction_output_protocol,
)
from openviking.session.memory.memory_isolation_handler import MemoryIsolationHandler
from openviking.session.memory.merge_op import (
    FieldType,
    ImmutableOp,
    MergeOp,
    MergeOpFactory,
    PatchOp,
)
from openviking.session.memory.page_id_map import ResponsePageIdAllocator
from openviking.session.memory.schema_model_generator import SchemaModelGenerator
from openviking.session.memory.tools import (
    MEMORY_TOOLS_REGISTRY,
    discardable_memory_directory_file,
    memory_directory_entries,
    memory_search_tags,
)
from openviking.session.memory.utils.json_parser import JsonUtils
from openviking.session.memory.utils.memory_file_utils import MemoryFileUtils
from openviking.session.memory.utils.uri import generate_uri, memory_matches_uri_ignoring_case
from openviking.storage.acl import AclAction
from openviking.storage.viking_fs import VikingFS, get_viking_fs
from openviking.telemetry import bind_telemetry_stage, tracer
from openviking_cli.utils import get_logger
from openviking_cli.utils.config import get_openviking_config

logger = get_logger(__name__)

# Memory extraction may rewrite an entire memory file in one response. Without an
# explicit cap, providers fall back to a small server-side default (e.g. Ark's
# 4096) and truncate the program mid-string, making the output unusable. This is
# a functional floor for extraction, tuned for the primary Doubao models.
# Models whose max output tokens is BELOW this value (e.g. gpt-4o-mini at 16384)
# must set `vlm.max_tokens` in ov.conf to their own limit to override this default.
_DEFAULT_EXTRACTION_MAX_OUTPUT_TOKENS = 32768


# Compiled prompt-schema artifacts depend only on static inputs. Reuse the base
# generator/model across commits, but keep every request-scoped object out of the
# cache (notably ExtractionOutputContext and provider-extended model subclasses).
_PROMPT_SCHEMA_CACHE_MAX = 8
_PROMPT_SCHEMA_CACHE: "OrderedDict[Tuple[Any, ...], Tuple[Any, Any]]" = OrderedDict()
_PROMPT_SCHEMA_CACHE_LOCK = threading.RLock()


def _fingerprint_value(value: Any) -> Any:
    if hasattr(value, "model_dump"):
        return value.model_dump()
    if isinstance(value, dict):
        return {str(key): _fingerprint_value(item) for key, item in value.items()}
    if isinstance(value, (list, tuple)):
        return [_fingerprint_value(item) for item in value]
    return value


def _schemas_fingerprint(schemas: List[Any]) -> str:
    """Return a deterministic fingerprint of the complete schema definitions."""
    schema_payloads = []
    for schema in schemas:
        model_fields = getattr(type(schema), "model_fields", None)
        if model_fields:
            schema_payloads.append(
                {name: _fingerprint_value(getattr(schema, name)) for name in model_fields}
            )
        elif hasattr(schema, "model_dump"):
            schema_payloads.append(schema.model_dump())
        else:
            schema_payloads.append(str(schema))
    payload = json.dumps(
        schema_payloads,
        sort_keys=True,
        ensure_ascii=False,
        default=str,
    )
    return hashlib.sha256(payload.encode("utf-8")).hexdigest()


def _sorted_scope_ids(role_scope: Any, attribute: str) -> Tuple[str, ...]:
    """Return a stable, complete copy of one role-scope identifier list."""
    values = getattr(role_scope, attribute, None) if role_scope is not None else None
    return tuple(sorted(str(value) for value in (values or ())))


def _get_or_build_prompt_schema_artifacts(
    *,
    schemas: List[Any],
    output_language: str,
    output_format: str,
    link_enabled: bool,
    consolidation: bool,
    role_scope: Any,
) -> Tuple[Any, Any, Any]:
    """Reuse base artifacts across requests when all construction inputs match."""
    cache_key = (
        _schemas_fingerprint(schemas),
        str(output_language),
        bool(link_enabled),
        bool(consolidation),
        _sorted_scope_ids(role_scope, "peer_ids"),
    )
    with _PROMPT_SCHEMA_CACHE_LOCK:
        cached = _PROMPT_SCHEMA_CACHE.get(cache_key)
        if cached is None:
            generator = SchemaModelGenerator(
                schemas,
                template_context={"language": output_language},
                consolidation=consolidation,
            )
            generator.generate_all_models()
            cached = (
                generator,
                generator.create_structured_operations_model(role_scope),
            )
            _PROMPT_SCHEMA_CACHE[cache_key] = cached
            while len(_PROMPT_SCHEMA_CACHE) > _PROMPT_SCHEMA_CACHE_MAX:
                _PROMPT_SCHEMA_CACHE.popitem(last=False)
        else:
            _PROMPT_SCHEMA_CACHE.move_to_end(cache_key)

    generator, operations_model = cached
    # Output protocol instances carry request/retry state. Recreate them per run
    # instead of sharing a global instance across concurrent extraction loops.
    return generator, operations_model, create_extraction_output_protocol(output_format)


@dataclass
class _EventRepairOperations:
    """Server-filtered operation set accepted from one Event repair response."""

    events: List[Dict[str, Any]]
    delete_ids: List[Any] = field(default_factory=list)
    links: List[WikiLink] = field(default_factory=list)


_EVENT_RETRYABLE_RESOLUTION_SKIP_CODES = {
    MemoryOperationSkipCode.INVALID_PEER_ID,
    MemoryOperationSkipCode.INVALID_RANGES,
    MemoryOperationSkipCode.AMBIGUOUS_TARGET,
    MemoryOperationSkipCode.NO_WRITABLE_TARGET,
}


_CANNED_REFUSAL_RE = re.compile(
    r"(抱歉|不好意思|很遗憾|sorry).{0,20}"
    r"(无法|不能|未能|不给|没有找到|未找到|can't|cannot|unable|won't|not able)",
    re.IGNORECASE,
)


def _looks_like_canned_refusal(content: str) -> bool:
    """Return whether a non-JSON LLM response looks like a generic refusal."""

    text = " ".join(str(content or "").split())
    if not text:
        return False
    if _CANNED_REFUSAL_RE.search(text):
        return True
    return any(
        phrase in text
        for phrase in (
            "您的问题我无法回答",
            "您的问题我无法识别",
            "我无法回答这个问题",
            "我无法给到相关内容",
            "这个问题未找到相关结果",
            "没有找到相关的结果",
            "I can't answer that",
            "I cannot answer that",
            "I can't help with that",
            "I cannot help with that",
        )
    )


def _preview_text(content: str, *, limit: int = 240) -> str:
    text = " ".join(str(content or "").split())
    if len(text) <= limit:
        return text
    return text[: limit - 3] + "..."


class ExtractLoop:
    """
    Simplified ReAct orchestrator for memory updates.

    Workflow:
    0. Pre-fetch: System performs ls + read .overview.md + search (via strategy)
    1. LLM call with tools: Model decides to either use tools OR output final operations
    2. If tools used: Execute and continue loop
    3. If operations output: Return and finish
    """

    def __init__(
        self,
        vlm: VLMBase,
        viking_fs: Optional[VikingFS] = None,
        model: Optional[str] = None,
        max_iterations: int = 3,
        ctx: Optional[RequestContext] = None,
        context_provider: Optional[Any] = None,  # ExtractContextProvider
        isolation_handler: MemoryIsolationHandler = None,
        thinking: Optional[bool] = None,
        max_output_tokens: Optional[int] = None,
    ):
        """
        Initialize the ExtractLoop.

        Args:
            vlm: VLM instance (from openviking.models.vlm.base)
            viking_fs: VikingFS instance for storage operations
            model: Model name to use
            max_iterations: Maximum number of ReAct iterations (default: 3)
            ctx: Request context
            context_provider: ExtractContextProvider - 必须提供（由 provider 加载 schema）
            thinking: Per-call thinking override for this extraction loop. True/False
                force the mode for every call; None (default) defers to the VLM
                backend's configured thinking policy.
            max_output_tokens: Per-call output cap for the extraction LLM. When None, the
                configured vlm.max_tokens is used, falling back to a value large enough for
                full memory rewrites so providers do not apply a small server-side default
                (e.g. Ark's 4096) and truncate the program mid-string.
        """
        self.vlm = vlm
        self.viking_fs = viking_fs or get_viking_fs()
        self.model = model or self.vlm.model
        self.max_iterations = max_iterations
        self.ctx = ctx
        self.context_provider = context_provider
        self.thinking = thinking
        self.max_output_tokens = max_output_tokens
        # Resolved in run() via _resolve_effective_max_output_tokens(); default to
        # the extraction floor so a direct _call_llm() before run() stays safe.
        self._effective_max_output_tokens = (
            max_output_tokens
            if max_output_tokens is not None
            else _DEFAULT_EXTRACTION_MAX_OUTPUT_TOKENS
        )
        # Use provided isolation_handler or create one in run()
        self._isolation_handler = isolation_handler
        # Track format error retry (max 1 retry)
        self._format_retry_count = 0
        self._last_llm_failure_kind: Optional[str] = None
        self._last_llm_failure_content: str = ""
        self._last_parse_error: Optional[str] = None

        # Schema 生成器（在 run() 中初始化）
        self.schema_model_generator = None

        # 预计算：避免每次迭代重复计算
        self._tool_schemas: Optional[List[Dict[str, Any]]] = None
        self._operations_model: Optional[Any] = None
        self._output_protocol: Optional[ExtractionOutputProtocol] = None
        self._output_context: Optional[ExtractionOutputContext] = None

        # Transaction handle for file locking
        self._transaction_handle = None
        # Flag to disable tools in next iteration after unknown tool error
        self._disable_tools_for_iteration = False

        self._tool_ctx = None

    async def run(self) -> Tuple[Optional[Any], List[Dict[str, Any]]]:
        """
        Run the simplified ReAct loop for memory updates.

        Returns:
            Tuple of (final operations, tools_used list). Exhausted format errors
            return None when no validated operations can be retained.
        """
        iteration = 0
        max_iterations = self.max_iterations
        final_operations = None
        raw_links = []
        tools_used: List[Dict[str, Any]] = []
        # Reset format retry counter for each run
        self._format_retry_count = 0
        patch_repair_count = 0
        resolution_repair_count = 0
        directory_candidates: list[DirectoryOperation] | None = None
        directory_inspection_base: Optional[Tuple[ResolvedOperations, List]] = None
        pending_resolution_repair: Optional[Tuple[ResolvedOperations, List]] = None
        resolution_repair_ranges_only = True

        # 从 provider 获取 schemas（内部自动加载 registry）
        schemas = self.context_provider.get_memory_schemas(self.ctx)
        output_language = self.context_provider.get_output_language()

        # Resolve global link support before generating the operations model.
        config = get_openviking_config()
        self._link_enabled = config.memory.link_enabled if config.memory else False

        self._resolve_effective_max_output_tokens()

        # 获取 ExtractContext（整个流程复用）
        self._extract_context = self.context_provider.get_extract_context()
        if self._extract_context is None:
            raise ValueError("Failed to get ExtractContext from provider")

        # 预计算 operations_model
        role_scope = self._isolation_handler.get_read_scope() if self._isolation_handler else None

        output_format = getattr(config.memory, "extraction_output_format", "python")
        consolidation = getattr(self.context_provider, "is_consolidation", False)
        (
            self.schema_model_generator,
            self._operations_model,
            self._output_protocol,
        ) = _get_or_build_prompt_schema_artifacts(
            schemas=schemas,
            output_language=output_language,
            output_format=output_format,
            link_enabled=self._link_enabled,
            consolidation=consolidation,
            role_scope=role_scope,
        )

        # Providers may append request-scoped operation fields (for example
        # directory_merges) and mutate their own schema inventory. The extension
        # must run on every request against the cached base model.
        directory_operations: tuple[str, ...] = ()
        extend_model = getattr(type(self.context_provider), "extend_operations_model", None)
        if extend_model is not None:
            self._operations_model = extend_model(
                self.context_provider, self._operations_model, schemas
            )
            directory_operations = self.context_provider.directory_operations

        allowed_tools = tuple(self.context_provider.get_tools())
        self._set_tool_schemas(allowed_tools)

        self._output_context = ExtractionOutputContext(
            operations_model=self._operations_model,
            schemas=tuple(schemas),
            page_id_map=self._extract_context.page_id_map,
            read_file_contents=self.context_provider.read_file_contents,
            link_enabled=self._link_enabled,
            consolidation=consolidation,
            role_scope=role_scope,
            available_tools=allowed_tools,
            template_context={"language": output_language},
            directory_operations=directory_operations,
        )
        tracer.set("memory.extraction.output_format", output_format)

        # Build initial messages from provider
        messages = []
        reference_rules = self._output_protocol.render_reference_rules(self._output_context)
        provider_instruction = self._output_protocol.normalize_provider_instruction(
            self.context_provider.instruction()
        )
        output_contract = self._output_protocol.render_contract(self._output_context)
        context_rules = self._output_protocol.render_context_rules(self._output_context)
        messages.append(
            {
                "role": "system",
                "content": f"""
{provider_instruction}
{reference_rules}
{context_rules}
{output_contract}
        """,
            }
        )

        # Pre-fetch context via provider
        tool_call_messages = await self.context_provider.prefetch()
        prefetch_messages = self._output_protocol.render_prefetch_messages(
            tool_call_messages, self._output_context
        )
        messages.extend(prefetch_messages)

        for uri in self.context_provider.read_file_contents:
            self._extract_context.page_id_map.get_page_id(uri)

        while iteration < max_iterations:
            iteration += 1
            if self._output_context.supports_directory_merges:
                tools = tuple(self.context_provider.get_tools())
                if directory_inspection_base is not None:
                    # Reserve the last two turns for a batch of reads and confirmation.
                    if "ls" in tools and iteration < max_iterations - 1:
                        tools = ("ls",)
                    elif "read" in tools and iteration < max_iterations:
                        tools = ("read",)
                        max_iterations = iteration + 1
                    else:
                        tools = ()
                        max_iterations = iteration
                if tools != self._output_context.available_tools:
                    self._set_tool_schemas(tools)
                    self._output_context.available_tools = tools
            tracer.info(f"ReAct iteration {iteration}/{max_iterations}")

            # Check if this is the last iteration - force final result
            is_last_iteration = iteration >= max_iterations

            # If last iteration, add a message telling the model to return result directly
            if is_last_iteration:
                messages.append(
                    {
                        "role": "user",
                        "content": self._build_final_operations_instruction(),
                    }
                )

            # Call LLM with tools - model decides: tool calls OR final operations.
            # The VLM backend traces the (human-readable) input and output, so we do
            # not re-dump them here (avoids duplicate, oversized span events).
            tool_calls, operations = await self._call_llm(messages)

            if tool_calls and (directory_inspection_base is None or not is_last_iteration):
                has_unknown_tool = await self._execute_tool_calls(messages, tool_calls, tools_used)
                # If model called an unknown tool, disable tools in next iteration
                if has_unknown_tool:
                    self._disable_tools_for_iteration = True
                    tracer.info("Unknown tool called, will disable tools in next iteration")
                # Allow one extra iteration for refetch
                if iteration >= max_iterations:
                    max_iterations += 1
                    self._disable_tools_for_iteration = True
                    tracer.info(f"Extended max_iterations to {max_iterations} for tool call")
                continue

            if directory_inspection_base is not None:
                final_operations, raw_links = directory_inspection_base
                if operations is not None:
                    final_operations = await self._resolve_directory_confirmation(
                        operations, final_operations
                    )
                break

            # If model returned final operations, check if refetch is needed
            if operations is not None:
                if self._output_context.supports_directory_merges and directory_candidates is None:
                    directory_candidates = list(getattr(operations, "directory_merges", ()))
                if pending_resolution_repair is not None:
                    operations = self._event_resolution_repair_subset(
                        operations,
                        pending_resolution_repair[0],
                        ranges_only=resolution_repair_ranges_only,
                    )
                candidate_operations, candidate_links = await self.resolve_operations(operations)
                if pending_resolution_repair is not None:
                    base_operations, base_links = pending_resolution_repair
                    final_operations = self._merge_event_resolution_repair(
                        base_operations,
                        candidate_operations,
                    )
                    raw_links = base_links
                    # Refetch and patch retries must keep using the validated base.
                else:
                    final_operations = candidate_operations
                    raw_links = candidate_links
                # Check if any write_uris target existing files that weren't read
                refetch_uris = await self._check_unread_existing_files(final_operations)
                if refetch_uris:
                    # New file context may require changes beyond the Event's ranges.
                    resolution_repair_ranges_only = False
                    tracer.info(f"Found unread existing files: {refetch_uris}, refetching...")
                    # Add refetch results to messages and continue loop
                    await self._add_refetch_results_to_messages(messages, refetch_uris)
                    # A valid program started a new generation phase with richer context.
                    # Give that regenerated response its own format-repair opportunity.
                    self._format_retry_count = 0
                    # Allow one extra iteration for refetch
                    if iteration >= max_iterations:
                        max_iterations += 1
                        tracer.info(f"Extended max_iterations to {max_iterations} for refetch")

                    continue
                patch_errors = await self._validate_patch_operations(final_operations)
                if patch_errors and patch_repair_count == 0:
                    resolution_repair_ranges_only = False
                    patch_repair_count += 1
                    max_iterations += 1
                    self._disable_tools_for_iteration = True
                    messages.append(
                        {
                            "role": "user",
                            "content": self._build_patch_repair_instruction(patch_errors),
                        }
                    )
                    tracer.info(
                        f"Extended max_iterations to {max_iterations} for retry patch repair"
                    )
                    continue
                # Only cache a fallback after reads and patch validation have completed.
                resolution_issues = self._retryable_resolution_issues(final_operations)
                if not patch_errors and resolution_issues and resolution_repair_count == 0:
                    resolution_repair_count += 1
                    pending_resolution_repair = (final_operations, raw_links)
                    resolution_repair_ranges_only = True
                    max_iterations += 1
                    self._disable_tools_for_iteration = True
                    messages.append(
                        {
                            "role": "user",
                            "content": self._build_resolution_repair_instruction(resolution_issues),
                        }
                    )
                    tracer.info(
                        "Extended max_iterations to "
                        f"{max_iterations} for retry memory target resolution",
                        console=True,
                    )
                    continue
                if directory_candidates and not patch_errors and not resolution_issues:
                    inspection = self.context_provider.select_directory_operations(
                        directory_candidates
                    )
                    if inspection:
                        directories = self.context_provider.directory_inspection_paths()
                        directory_inspection_base = (final_operations, raw_links)
                        self._disable_tools_for_iteration = False
                        max_iterations = iteration + len(directories) + 2
                        inspection += self._directory_inspection_card_changes(
                            final_operations, directories
                        )
                        messages.append({"role": "user", "content": inspection})
                        continue
                break
            # If no tool calls either, continue to next iteration (don't break!)
            failure_kind = self._last_llm_failure_kind or "unknown"
            parse_error = self._last_parse_error
            # Add format error message if parse failed (max 1 retry). This may raise
            # max_iterations, granting one more attempt after this failure.
            if failure_kind == "budget_exhausted":
                if pending_resolution_repair is not None:
                    final_operations, raw_links = pending_resolution_repair
                    pending_resolution_repair = None
                    tracer.info(
                        "Event resolution repair response was cut off by the output budget; "
                        "keeping the validated first-pass operations",
                        console=True,
                    )
                    break
                # Truncation is not an ordinary format mistake: a same-cap format
                # retry would only hit the budget again, and replaying the
                # truncated output just grows the prompt. Fail fast with the
                # dedicated error recorded by _call_llm().
                raise RuntimeError(f"Memory extraction aborted: {parse_error or failure_kind}")

            if self._format_retry_count == 0:
                self._format_retry_count += 1
                max_iterations += 1
                retry_reason = "refusal_text" if failure_kind == "refusal_text" else "format_retry"
                tracer.info(f"Extended max_iterations to {max_iterations} for {retry_reason}")
                self._add_format_error_message(messages)

            # A failure is only terminal when no retry attempt remains after it.
            retry_remaining = iteration < max_iterations
            if retry_remaining:
                # Recoverable: another attempt will run. Keep it in the trace only,
                # not the console/log stream.
                logger.info(
                    "memory operations parse failed; retrying error_code=%s attempt=%d retry_limit=%d",
                    failure_kind,
                    iteration,
                    max_iterations,
                    extra={"degraded": True},
                )
            else:
                # ERROR: no attempt remains to repair the invalid response.
                logger.debug(
                    "memory operations parse exhausted error_code=%s attempt=%d retry_limit=%d",
                    failure_kind,
                    iteration,
                    max_iterations,
                )

            # Preserve a valid first pass when only its resolution repair failed.
            if not retry_remaining:
                if pending_resolution_repair is not None:
                    final_operations, raw_links = pending_resolution_repair
                    pending_resolution_repair = None
                    tracer.info(
                        "Event resolution repair response could not be parsed; "
                        "keeping the first-pass operations",
                        console=True,
                    )
                    break
                if failure_kind == "parse_error":
                    logger.info(
                        "memory operations parse exhausted; returning empty result",
                        extra={"degraded": True},
                    )
                    return None, tools_used
                raise RuntimeError(
                    "Final response could not be parsed as operations "
                    f"after {max_iterations} iterations "
                    f"(failure_kind={failure_kind})"
                )

            self._disable_tools_for_iteration = (
                not self._output_protocol.keep_tools_enabled_after_parse_error(
                    self._last_parse_error
                )
            )
            continue

        if final_operations is None:
            if iteration >= max_iterations:
                raise RuntimeError(f"Reached {max_iterations} iterations without completion")
            else:
                raise RuntimeError("ReAct loop completed but no operations generated")

        tracer.info(f"final_operations={final_operations.model_dump_json(indent=4)}")

        # Resolve links after the loop completes using the URIs already bound in resolve_operations().
        await self.finalize_operations(final_operations, raw_links)

        return final_operations, tools_used

    def _resolve_effective_max_output_tokens(self) -> None:
        """Resolve the extraction output cap.

        Priority: explicit per-loop value > resolved VLM max_tokens >
        _DEFAULT_EXTRACTION_MAX_OUTPUT_TOKENS. The default is a functional floor
        that suits the primary Doubao models; a model with a lower max output
        (e.g. gpt-4o-mini) must set vlm.max_tokens in ov.conf to override it.
        """
        if self.max_output_tokens is not None:
            self._effective_max_output_tokens = self.max_output_tokens
            return
        configured = getattr(self.vlm, "max_tokens", None)
        self._effective_max_output_tokens = (
            configured if configured is not None else _DEFAULT_EXTRACTION_MAX_OUTPUT_TOKENS
        )

    def _budget_exhausted_error(self, response: Any, content: str) -> str:
        """Build the dedicated, actionable error for a truncated response.

        Truncation is detected only from the backend's explicit
        ``finish_reason == "length"``; token counters are never used to infer it.
        """
        usage = getattr(response, "usage", None)
        completion_tokens = usage.get("completion_tokens") if isinstance(usage, dict) else None
        details = f"finish_reason='length', output cap={self._effective_max_output_tokens} tokens"
        if completion_tokens:
            details += f", completion_tokens={completion_tokens}"
        return (
            "Response was cut off by the output-token budget "
            f"({details}), response_preview={_preview_text(content)!r}. "
            "Raise vlm.max_tokens in ov.conf or reduce the memory context before retrying."
        )

    def _retryable_resolution_issues(self, operations: ResolvedOperations) -> List[Dict[str, Any]]:
        issues: List[Dict[str, Any]] = []
        for operation in operations.upsert_operations:
            resolution_skip = operation.resolution_skip
            if (
                operation.uris
                or operation.memory_type != "events"
                or resolution_skip is None
                or resolution_skip.reason_code not in _EVENT_RETRYABLE_RESOLUTION_SKIP_CODES
            ):
                continue
            if resolution_skip.reason_code == MemoryOperationSkipCode.NO_WRITABLE_TARGET:
                if not self.ctx or not self.ctx.user:
                    continue
                if not self._has_writable_message_target():
                    continue
            issue = {
                "memory_type": operation.memory_type,
                "page_id": operation.page_id,
                "reason_code": resolution_skip.reason_code.value,
                "reason": resolution_skip.reason,
                "operation": operation.memory_fields,
            }
            issues.append(issue)
        return issues

    def _has_writable_message_target(self) -> bool:
        """Preserve legacy retries if the isolation handler cannot answer the check."""
        handler = self._isolation_handler
        has_writable_target = getattr(handler, "has_writable_message_target", None)
        if not callable(has_writable_target):
            return True
        try:
            return bool(has_writable_target())
        except Exception:
            logger.info(
                "unable to determine writable message targets; preserving resolution repair"
            )
            return True

    def _build_resolution_repair_instruction(self, issues: List[Dict[str, Any]]) -> str:
        return self._output_protocol.render_resolution_repair(issues)

    def _uri_belongs_to_schema(self, uri: str, schema: Any) -> Optional[bool]:
        """Return a path-based ownership result without trusting file metadata."""
        render_directories = getattr(self._isolation_handler, "render_schema_directories", None)
        if not callable(render_directories):
            return None
        try:
            directories = render_directories(schema)
        except Exception:
            return None
        if not isinstance(directories, (list, tuple, set)):
            return None
        directories = [
            directory.rstrip("/") for directory in directories if isinstance(directory, str)
        ]
        if not directories:
            return None
        filename_template = str(getattr(schema, "filename_template", "") or "").lstrip("/")
        if not filename_template:
            return None
        if schema.filename_has_variables():
            return any(uri.startswith(f"{directory}/") for directory in directories)
        return any(uri == f"{directory}/{filename_template}" for directory in directories)

    def _memory_type_for_uri(self, uri: str) -> Optional[str]:
        matches = [
            schema.memory_type
            for schema in self.context_provider.get_memory_schemas(self.ctx)
            if self._uri_belongs_to_schema(uri, schema) is True
        ]
        unique_matches = list(dict.fromkeys(matches))
        return unique_matches[0] if len(unique_matches) == 1 else None

    @staticmethod
    def _is_retryable_event_operation(operation: ResolvedOperation) -> bool:
        return bool(
            operation.memory_type == "events"
            and not operation.uris
            and operation.resolution_skip is not None
            and operation.resolution_skip.reason_code in _EVENT_RETRYABLE_RESOLUTION_SKIP_CODES
        )

    @classmethod
    def _event_resolution_repair_subset(
        cls,
        operations: Any,
        original: ResolvedOperations,
        *,
        ranges_only: bool = True,
    ) -> _EventRepairOperations:
        """Keep one response per failed Event; limit the initial repair to ranges."""
        failed_events = {
            operation.page_id: operation
            for operation in original.upsert_operations
            if cls._is_retryable_event_operation(operation) and operation.page_id is not None
        }
        candidates: Dict[int, List[Dict[str, Any]]] = {}
        for item in getattr(operations, "events", None) or []:
            item_dict = dict(item)
            page_id = item_dict.get("page_id")
            if page_id in failed_events:
                candidates.setdefault(page_id, []).append(item_dict)

        repaired_items: List[Dict[str, Any]] = []
        for page_id, failed_operation in failed_events.items():
            page_candidates = candidates.get(page_id, [])
            if len(page_candidates) != 1:
                if page_candidates:
                    logger.info(
                        "ambiguous event repair ignored page_hash=%s total=%d",
                        short_hash(str(page_id)),
                        len(page_candidates),
                        extra={"degraded": True},
                    )
                continue

            candidate = page_candidates[0]
            expected_name = failed_operation.memory_fields.get("event_name")
            if candidate.get("event_name") != expected_name or candidate.get("ranges") is None:
                logger.info(
                    "mismatched event repair ignored page_hash=%s",
                    short_hash(str(page_id)),
                    extra={"degraded": True},
                )
                continue

            fields = failed_operation.memory_fields if ranges_only else candidate
            repaired_item = {
                key: value for key, value in fields.items() if key not in {"memory_type", "user_id"}
            }
            repaired_item["ranges"] = candidate["ranges"]
            repaired_item["page_id"] = page_id
            repaired_items.append(repaired_item)

        return _EventRepairOperations(events=repaired_items)

    @classmethod
    def _merge_event_resolution_repair(
        cls,
        original: ResolvedOperations,
        repair: ResolvedOperations,
    ) -> ResolvedOperations:
        """Replace only failed Events; preserve every other first-pass operation."""
        failed_page_ids = {
            operation.page_id
            for operation in original.upsert_operations
            if cls._is_retryable_event_operation(operation)
        }
        failed_event_names = {
            operation.page_id: operation.memory_fields.get("event_name")
            for operation in original.upsert_operations
            if cls._is_retryable_event_operation(operation)
        }
        repaired_events: Dict[int, ResolvedOperation] = {}
        duplicate_page_ids = set()
        for operation in repair.upsert_operations:
            if (
                operation.memory_type != "events"
                or operation.page_id not in failed_page_ids
                or operation.memory_fields.get("event_name")
                != failed_event_names.get(operation.page_id)
            ):
                continue
            if operation.page_id in repaired_events:
                duplicate_page_ids.add(operation.page_id)
                continue
            repaired_events[operation.page_id] = operation
        for page_id in duplicate_page_ids:
            repaired_events.pop(page_id, None)

        merged_operations: List[ResolvedOperation] = []
        for operation in original.upsert_operations:
            if cls._is_retryable_event_operation(operation):
                repaired_operation = repaired_events.get(operation.page_id)
                merged_operations.append(repaired_operation or operation)
                continue
            merged_operations.append(operation)

        return original.model_copy(
            update={
                "upsert_operations": merged_operations,
            }
        )

    @staticmethod
    def _normalize_page_id_reference(
        raw_page_id: Optional[int],
        page_id_assignments: Dict[int, List[int]],
        page_id_map: Any,
    ) -> Tuple[Optional[int], bool]:
        """Return the normalized response ID and whether the reference is ambiguous."""
        if raw_page_id is None:
            return None, False
        assigned_ids = page_id_assignments.get(raw_page_id, [])
        if not assigned_ids:
            return raw_page_id, False

        unique_ids = list(dict.fromkeys(assigned_ids))
        existing_uri = page_id_map.resolve(raw_page_id) if page_id_map else None
        if len(unique_ids) != 1 or (existing_uri is not None and unique_ids[0] != raw_page_id):
            return None, True
        return unique_ids[0], False

    @classmethod
    def _normalize_operation_links(
        cls,
        raw_links: List[WikiLink],
        page_id_assignments: Dict[int, List[int]],
        page_id_map: Any,
    ) -> List[WikiLink]:
        if not raw_links or not page_id_assignments:
            return raw_links

        normalized_links: List[WikiLink] = []
        for link in raw_links:
            updates: Dict[str, int] = {}
            ambiguous = False
            for field_name in ("f", "t"):
                raw_page_id = getattr(link, field_name, None)
                normalized_page_id, is_ambiguous = cls._normalize_page_id_reference(
                    raw_page_id,
                    page_id_assignments,
                    page_id_map,
                )
                if is_ambiguous:
                    ambiguous = True
                    break
                if normalized_page_id != raw_page_id:
                    updates[field_name] = normalized_page_id
            if ambiguous:
                logger.info(
                    "ambiguous normalized memory link skipped from_hash=%s to_hash=%s",
                    short_hash(str(link.f)),
                    short_hash(str(link.t)),
                    extra={"degraded": True},
                )
                continue
            normalized_links.append(link.model_copy(update=updates) if updates else link)
        return normalized_links

    def _assign_response_page_ids(
        self,
        operations: Any,
        schemas: List[Any],
        page_id_map: Any,
    ) -> Tuple[Dict[Tuple[int, int], int], Dict[int, List[int]]]:
        """Assign unique IDs to new logical operations within one candidate response."""
        entries: List[Tuple[int, int, Optional[int], bool]] = []
        for schema_index, schema in enumerate(schemas):
            value = getattr(operations, schema.memory_type, None)
            if value is None:
                continue
            items = value if isinstance(value, list) else [value]
            is_add_only = getattr(schema, "operation_mode", "upsert") == "add_only"
            for item_index, item in enumerate(items):
                requested_page_id = dict(item).get("page_id")
                entries.append((schema_index, item_index, requested_page_id, is_add_only))

        assigned_page_ids: Dict[Tuple[int, int], int] = {}
        page_id_assignments: Dict[int, List[int]] = {}
        page_id_allocator = None

        # Keep upsert IDs stable before allocating IDs for add_only operations.
        entries.sort(key=lambda entry: entry[3])
        for schema_index, item_index, requested_page_id, is_add_only in entries:
            existing_uri = None
            if not is_add_only and requested_page_id is not None and page_id_map is not None:
                existing_uri = page_id_map.resolve(requested_page_id)
            if existing_uri is not None:
                page_id = requested_page_id
            else:
                if page_id_allocator is None:
                    allocator_factory = getattr(
                        page_id_map,
                        "new_page_id_allocator",
                        None,
                    )
                    page_id_allocator = (
                        allocator_factory()
                        if callable(allocator_factory)
                        else ResponsePageIdAllocator()
                    )
                page_id = page_id_allocator.allocate(requested_page_id)

            assigned_page_ids[(schema_index, item_index)] = page_id
            if requested_page_id is not None:
                page_id_assignments.setdefault(requested_page_id, []).append(page_id)

        return assigned_page_ids, page_id_assignments

    async def resolve_operations(self, operations) -> tuple[ResolvedOperations, List]:
        tracer.info(f"operations={JsonUtils.dumps(operations)}")
        upsert_operations: List[ResolvedOperation] = []
        delete_file_contents: List[MemoryFile] = []
        errors: List[str] = []
        invalid_reference_page_ids: set[int] = set()

        role_scope = self._isolation_handler.get_read_scope()
        page_id_map = getattr(self._extract_context, "page_id_map", None)
        schemas = list(self.context_provider.get_memory_schemas(self.ctx))
        if getattr(self.context_provider, "is_consolidation", False):
            payload = {}
            for schema in schemas:
                value = getattr(operations, schema.memory_type, None)
                if value:
                    items = value if isinstance(value, list) else [value]
                    payload[schema.memory_type] = [dict(item) for item in items]
            ExtractionOutputContext(
                operations_model=type(operations),
                schemas=tuple(schemas),
                page_id_map=page_id_map,
                read_file_contents=self.context_provider.read_file_contents,
                link_enabled=False,
                consolidation=True,
            ).validate_creates(payload)
        assigned_page_ids, page_id_assignments = self._assign_response_page_ids(
            operations,
            schemas,
            page_id_map,
        )

        for schema_index, schema in enumerate(schemas):
            memory_type = schema.memory_type
            is_add_only = getattr(schema, "operation_mode", "upsert") == "add_only"
            value = getattr(operations, memory_type, None)
            if value is None:
                continue

            items = value if isinstance(value, list) else [value]

            for item_index, item in enumerate(items):
                item_dict = dict(item)
                item_dict["memory_type"] = memory_type
                identity_resolution_skip = None
                classify_identity_fields = getattr(
                    self._isolation_handler,
                    "_classify_identity_fields",
                    None,
                )
                if callable(classify_identity_fields):
                    identity_resolution_skip = classify_identity_fields(
                        item_dict,
                        memory_type_schema=schema,
                    )
                try:
                    self._isolation_handler.fill_identity_fields(
                        item_dict,
                        role_scope=role_scope,
                        memory_type_schema=schema,
                    )
                except TypeError as exc:
                    # Some tests and older custom isolation handlers implement
                    # the pre-schema signature ``fill_identity_fields(item,
                    # role_scope=None)``.  Keep that extension point working
                    # while the real handler can still use schema peer settings.
                    if "memory_type_schema" not in str(exc):
                        raise
                    self._isolation_handler.fill_identity_fields(
                        item_dict,
                        role_scope=role_scope,
                    )
                if not isinstance(identity_resolution_skip, MemoryOperationSkip):
                    identity_resolution_skip = None

                requested_page_id = item_dict.pop("page_id", None)
                page_id = assigned_page_ids[(schema_index, item_index)]
                resolved_op = ResolvedOperation(
                    old_memory_file_content=None,
                    memory_fields=item_dict,
                    memory_type=memory_type,
                    uris=[],
                    page_id=page_id,
                    resolution_skip=identity_resolution_skip,
                )

                try:
                    resolved_uri = None
                    if (
                        not is_add_only
                        and requested_page_id is not None
                        and page_id_map is not None
                    ):
                        resolved_uri = page_id_map.resolve(requested_page_id)
                    if resolved_uri:
                        old_content = self.context_provider.read_file_contents.get(resolved_uri)
                        belongs_to_schema = self._uri_belongs_to_schema(resolved_uri, schema)
                        if belongs_to_schema is False:
                            invalid_reference_page_ids.add(requested_page_id)
                            existing_memory_type = self._memory_type_for_uri(resolved_uri)
                            resolved_op.resolution_skip = MemoryOperationSkip(
                                reason_code=MemoryOperationSkipCode.PAGE_ID_TYPE_MISMATCH,
                                reason=(
                                    f"page_id {page_id} belongs to memory type "
                                    f"{existing_memory_type or 'another schema'}, not {memory_type}"
                                ),
                            )
                        else:
                            resolved_op.uris = [resolved_uri]
                            # Existing page IDs retain their historical precedence over
                            # an invalid peer hint. Keep the hint runtime-only and do
                            # not persist it into memory metadata.
                            resolved_op.resolution_skip = None
                        if old_content is not None and resolved_op.uris:
                            resolved_op.old_memory_file_content = old_content
                            immutable_fields = {
                                field.name
                                for field in schema.fields
                                if field.merge_op == MergeOp.IMMUTABLE
                            }
                            preserved_fields = set(immutable_fields)
                            preserved_fields.update(schema.identity_fields(include_peer_id=False))
                            for field_name in preserved_fields:
                                old_value = old_content.extra_fields.get(field_name)
                                if not ImmutableOp.is_set(old_value):
                                    continue
                                new_value = resolved_op.memory_fields.get(field_name)
                                if field_name in immutable_fields or not ImmutableOp.is_set(
                                    new_value
                                ):
                                    resolved_op.memory_fields[field_name] = old_value
                            target_uri = await self._updated_uri_for_existing_operation(
                                resolved_op,
                                schema=schema,
                                source_uri=resolved_uri,
                            )
                            if target_uri != resolved_uri:
                                resolved_op.uris = [target_uri]
                    else:
                        resolved_op.uris = self._isolation_handler.calculate_memory_uris(
                            memory_type_schema=schema,
                            operation=resolved_op,
                            extract_context=self._extract_context,
                        )
                except ValueError as exc:
                    resolved_op.uris = []
                    resolved_op.resolution_skip = MemoryOperationSkip(
                        reason_code=MemoryOperationSkipCode.INVALID_URI_TEMPLATE_VARS,
                        reason=str(exc),
                    )
                    logger.info(
                        "unrenderable memory operation skipped type_hash=%s page_hash=%s error_type=%s",
                        short_hash(str(memory_type)),
                        short_hash(str(page_id)),
                        type(exc).__name__,
                        extra={"degraded": True, "error_type": type(exc).__name__},
                    )

                if (
                    getattr(self.context_provider, "is_consolidation", False)
                    and schema.requires_messages()
                    and resolved_op.uris
                    and (
                        resolved_op.old_memory_file_content is None
                        or resolved_op.uris != [resolved_op.old_memory_file_content.uri]
                    )
                ):
                    raise ValueError(f"Cannot create {memory_type} without original messages")
                upsert_operations.append(resolved_op)

        delete_replacements: dict[str, str] = {}
        delete_ids = self._normalize_delete_ids(getattr(operations, "delete_ids", []) or [])
        for delete_id in delete_ids:
            if delete_id.delete_page_id is None or page_id_map is None:
                continue
            delete_uri = page_id_map.resolve(delete_id.delete_page_id)
            if not delete_uri:
                continue
            if is_static_agent_memory(delete_uri):
                logger.debug(
                    "static agent memory automatic deletion skipped uri=%s",
                    safe_uri_for_log(delete_uri),
                )
                continue
            old_content = self.context_provider.read_file_contents.get(delete_uri)
            if not old_content:
                continue
            replacement_page_id = delete_id.replacement_page_id
            replacement_uri = None
            if replacement_page_id is not None:
                if replacement_page_id in invalid_reference_page_ids:
                    logger.info(
                        "memory delete replacement type mismatch; skipping page_hash=%s replacement_hash=%s",
                        short_hash(str(delete_id.delete_page_id)),
                        short_hash(str(delete_id.replacement_page_id)),
                    )
                    continue
                replacement_page_id, ambiguous = self._normalize_page_id_reference(
                    replacement_page_id,
                    page_id_assignments,
                    page_id_map,
                )
                if ambiguous:
                    logger.info(
                        "memory delete replacement ambiguous; skipping page_hash=%s replacement_hash=%s",
                        short_hash(str(delete_id.delete_page_id)),
                        short_hash(str(delete_id.replacement_page_id)),
                    )
                    continue
                replacement_uri = next(
                    (
                        op.uris[0]
                        for op in upsert_operations
                        if op.page_id == replacement_page_id and op.uris
                    ),
                    None,
                )
                if not replacement_uri:
                    replacement_uri = page_id_map.resolve(replacement_page_id)
                if not replacement_uri:
                    errors.append(
                        f"Unresolved replacement page_id {replacement_page_id} for {delete_uri}"
                    )
                    continue
                if replacement_uri == delete_uri:
                    # Distinct proposed pages can resolve to the same existing file.
                    if replacement_page_id == delete_id.delete_page_id or not any(
                        op.page_id == replacement_page_id
                        and op.uris == [delete_uri]
                        and not op.resolution_skip
                        for op in upsert_operations
                    ):
                        errors.append(
                            f"Delete references its own URI without a surviving update: {delete_uri}"
                        )
                    continue

            if all(file.uri != old_content.uri for file in delete_file_contents):
                delete_file_contents.append(old_content)
            if replacement_uri and replacement_uri != delete_uri:
                delete_replacements[delete_uri] = replacement_uri

        raw_links = getattr(operations, "links", None) or []
        if invalid_reference_page_ids:
            raw_links = [
                link
                for link in raw_links
                if link.f not in invalid_reference_page_ids
                and link.t not in invalid_reference_page_ids
            ]
        raw_links = self._normalize_operation_links(
            raw_links,
            page_id_assignments,
            page_id_map,
        )
        resolved = ResolvedOperations(
            upsert_operations=upsert_operations,
            delete_file_contents=delete_file_contents,
            errors=errors,
            delete_replacements=delete_replacements,
        )

        for op in upsert_operations:
            for uri in op.uris:
                old_content = self.context_provider.read_file_contents.get(uri)
                if old_content and op.old_memory_file_content is None:
                    op.old_memory_file_content = old_content
                    break

        return resolved, raw_links

    @staticmethod
    def _directory_inspection_card_changes(
        operations: ResolvedOperations, directories: set[str]
    ) -> str:
        """Show validated changes near the selected directories without replaying the draft."""
        writes = []
        for op in operations.upsert_operations:
            old = op.old_memory_file_content
            old_uri = old.uri if old else None
            if op.resolution_skip is None and any(
                uri and uri.rpartition("/")[0] in directories for uri in [old_uri, *op.uris]
            ):
                writes.append({"uri": old_uri, "write_uris": op.uris, "fields": op.memory_fields})
        deletes = [
            file.uri
            for file in operations.delete_file_contents
            if file.uri and file.uri.rpartition("/")[0] in directories
        ]
        if not writes and not deletes:
            return ""
        return "\n\n## Validated Ordinary Card Changes\n" + JsonUtils.dumps(
            {"writes": writes, "deleted_uris": deletes}
        )

    async def _resolve_directory_confirmation(
        self, operations: Any, ordinary: ResolvedOperations
    ) -> ResolvedOperations:
        """Add confirmed moves and same-name card changes to the validated ordinary writes."""
        plans = self.context_provider.resolve_directory_merges(
            getattr(operations, "directory_merges", ())
        )

        unavailable = {file.uri for file in ordinary.delete_file_contents if file.uri}
        deleted_from = {uri.rpartition("/")[0] for uri in unavailable}
        # Case-only merge validation reserves source deletes for verified replacements.
        # Defer those merges so they cannot drop a delete from ordinary extraction.
        deferred = {
            plan.source_uri: plan.target_uri
            for plan in plans
            if plan.is_case_only_merge and plan.source_uri in deleted_from
        }
        if deferred:
            plans = [
                plan
                for plan in plans
                if plan.source_uri not in deferred
                and not (plan.operation == "rename" and plan.source_uri in deferred.values())
            ]
        if not plans:
            return ordinary

        for op in ordinary.upsert_operations:
            old = op.old_memory_file_content
            if old and old.uri and op.uris != [old.uri]:
                unavailable.update([old.uri, *op.uris])
        observed = self.context_provider.read_file_contents.keys() - unavailable
        collisions = [
            group & observed for group in self.context_provider.directory_collision_groups(plans)
        ]
        collision_uris = {uri for group in collisions if len(group) > 1 for uri in group}
        combined = ordinary.model_copy(deep=True)
        if collision_uris:
            changes, _ = await self.resolve_operations(operations)
            page_id_map = self._extract_context.page_id_map
            replacements = {
                source: target
                for source, target in changes.delete_replacements.items()
                if any({source, target} <= group for group in collisions)
            }
            edits = {
                op.old_memory_file_content.uri: op
                for op in changes.upsert_operations
                if op.old_memory_file_content is not None
                and op.old_memory_file_content.uri in collision_uris
                and op.uris == [op.old_memory_file_content.uri]
                and op.page_id is not None
                and page_id_map.resolve(op.page_id) == op.uris[0]
                and op.old_memory_file_content.uri not in replacements
                and op.resolution_skip is None
            }
            touched = edits.keys() | replacements.keys()
            upserts = []
            for prior in combined.upsert_operations:
                if touched.isdisjoint(prior.uris):
                    upserts.append(prior)
                    continue
                if len(prior.uris) == 1 and (edit := edits.get(prior.uris[0])) is not None:
                    edit.memory_fields = prior.memory_fields | edit.memory_fields
                prior.uris = [uri for uri in prior.uris if uri not in touched]
                if prior.uris:
                    upserts.append(prior)
            combined.upsert_operations = upserts + list(edits.values())
            combined.delete_file_contents = [
                file for file in combined.delete_file_contents if file.uri not in touched
            ] + [file for file in changes.delete_file_contents if file.uri in replacements]
            for uri in touched:
                combined.delete_replacements.pop(uri, None)
            combined.delete_replacements.update(replacements)
            if edits and await self._validate_patch_operations(
                changes.model_copy(update={"upsert_operations": list(edits.values())})
            ):
                return ordinary

        combined.directory_merges = plans
        schemas = {
            schema.memory_type: schema
            for schema in self.context_provider.get_memory_schemas(self.ctx)
        }
        self._stage_directory_rename_writes(combined.upsert_operations, plans, schemas)
        await self._expand_directory_operations(combined, schemas)
        return combined

    async def _expand_directory_operations(
        self, operations: ResolvedOperations, schemas: dict[str, MemoryTypeSchema]
    ) -> None:
        """Resolve directory declarations against the card operations in this commit."""
        fs, ctx = self.viking_fs, self.ctx
        plans = operations.directory_merges
        directories = {uri for plan in plans for uri in (plan.source_uri, plan.target_uri)}
        physical: dict[str, dict[str, bool]] = {}
        present: set[str] = set()
        inaccessible: set[str] = set()
        for uri in sorted(directories):
            try:
                stat = await fs.stat_raw(uri, ctx=ctx)
                present.add(uri)
                if stat.get("isDir"):
                    physical[uri] = await memory_directory_entries(fs, uri, ctx)
            except Exception as exc:
                if not is_not_found_error(exc):
                    inaccessible.add(uri)
                    logger.info("Failed to list memory directory: %s", type(exc).__name__)

        entries = {uri: dict(physical.get(uri, {})) for uri in directories}
        writes = {}
        guarded_merges = {plan.source_uri: plan for plan in plans if plan.is_case_only_merge}
        retained_deletes = []
        for file in operations.delete_file_contents:
            parent, _, name = file.uri.rpartition("/")
            if plan := guarded_merges.get(parent):
                replacement = operations.delete_replacements.get(file.uri, "")
                replacement_parent, _, replacement_name = replacement.rpartition("/")
                if (
                    replacement_parent != plan.target_uri
                    or replacement_name.casefold() != name.casefold()
                    or file.memory_type != plan.memory_type
                ):
                    operations.delete_replacements.pop(file.uri, None)
                    continue
                target_card = self.context_provider.read_file_contents.get(replacement)
                if target_card is not None:
                    plan._replacement_targets[file.uri] = target_card.model_copy(deep=True)
            retained_deletes.append(file)
            if parent in entries:
                entries[parent].pop(name, None)
        operations.delete_file_contents = retained_deletes
        for op in operations.upsert_operations:
            old = op.old_memory_file_content
            if old and old.uri and old.uri not in op.uris:
                parent, _, name = old.uri.rpartition("/")
                if parent in entries:
                    entries[parent].pop(name, None)
            for uri in op.uris:
                parent, _, name = uri.rpartition("/")
                if parent in entries:
                    entries[parent][name] = False
                    writes[uri] = op

        incomplete: set[str] = set()
        uri_changes: dict[str, str] = {}
        for plan in plans:
            source, target = plan.source_uri, plan.target_uri
            rename = plan.operation == "rename"
            legacy_paths = plan.is_case_only_merge
            if rename and source in incomplete:
                plan._status = "skipped_incomplete_merge"
                continue
            if source in inaccessible or target in inaccessible:
                plan._status = "blocked"
                incomplete.add(target)
                continue
            if source not in physical or (not rename and target not in physical):
                plan._status = "source_missing" if source not in physical else "target_missing"
                incomplete.add(target)
                continue
            if rename and (target in present or entries[target]):
                plan._status = "target_exists"
                continue

            schema = schemas[plan.memory_type]
            occupied = {name.casefold() for name in (*physical.get(target, {}), *entries[target])}
            target_identity = schema.directory_identity_updates(target.rsplit("/", 1)[-1])
            user_space = source.partition("/memories/")[0].removeprefix("viking://user/")
            try:
                await fs._ensure_access(source, ctx, action=AclAction.MANAGE)
                await fs._ensure_access(target, ctx, action=AclAction.WRITE)
                moves = []
                remaining = False
                for name, is_dir in sorted(entries[source].items()):
                    uri = f"{source}/{name}"
                    destination_name = name.lower() if legacy_paths else name
                    destination = f"{target}/{destination_name}"
                    if is_dir or name.startswith(".") or not name.endswith(".md"):
                        if not is_dir and await discardable_memory_directory_file(
                            fs, uri, name, schema, ctx
                        ):
                            continue
                        remaining = True
                        continue
                    if name.casefold() in occupied:
                        plan._conflicts.append(uri)
                        remaining = True
                        continue
                    op = writes.get(uri)
                    if op is None:
                        raw = await fs.read_file(uri, ctx=ctx)
                        card = MemoryFileUtils.read(raw, uri=uri)
                        if card.memory_type != plan.memory_type:
                            remaining = True
                            continue
                        fields = card.extra_fields
                        if not legacy_paths and (
                            generate_uri(schema, fields, user_space) != uri
                            or generate_uri(schema, fields | target_identity, user_space)
                            != destination
                        ):
                            remaining = True
                            continue
                        op = ResolvedOperation(
                            old_memory_file_content=card,
                            memory_type=plan.memory_type,
                            memory_fields={},
                            uris=[uri],
                        )
                    if op.memory_type != plan.memory_type or op.uris != [uri]:
                        remaining = True
                        continue
                    if legacy_paths:
                        card = op.old_memory_file_content
                        if (
                            card is None
                            or not memory_matches_uri_ignoring_case(card, schema, user_space)
                            or generate_uri(schema, card.extra_fields | target_identity, user_space)
                            != destination
                        ):
                            remaining = True
                            continue
                    old_uri = op.old_memory_file_content.uri if op.old_memory_file_content else None
                    if old_uri:
                        await fs._ensure_access(old_uri, ctx, action=AclAction.WRITE)
                    await fs._ensure_file_changes_allowed([uri, destination], ctx)
                    tags = op.search_tags
                    if tags is None and old_uri:
                        tags = (
                            await memory_search_tags(fs._get_vector_store(), old_uri, ctx) or None
                        )
                    moves.append((name, uri, destination, op, old_uri, tags))
                    occupied.add(name.casefold())
            except Exception as exc:
                logger.info("Failed to prepare memory directory operation: %s", type(exc).__name__)
                plan._status = "blocked"
                incomplete.add(target)
                continue

            if remaining:
                if rename:
                    plan._status = "blocked"
                    continue
                incomplete.add(target)

            for name, uri, destination, op, old_uri, tags in moves:
                if uri not in writes:
                    operations.upsert_operations.append(op)
                op.uris = [destination]
                op.memory_fields.update(target_identity)
                op.directory_migration = bool(old_uri and old_uri != destination)
                op.search_tags = tags
                entries[source].pop(name)
                entries[target][destination.rsplit("/", 1)[-1]] = False
                writes.pop(uri, None)
                writes[destination] = op
                uri_changes[uri] = destination
                if old_uri:
                    plan._moved_sources.add(old_uri)

        for source, target in operations.delete_replacements.items():
            while target in uri_changes:
                target = uri_changes[target]
            operations.delete_replacements[source] = target

    @staticmethod
    def _stage_directory_rename_writes(
        operations: list[ResolvedOperation],
        plans: list[DirectoryOperation],
        schemas: dict[str, MemoryTypeSchema],
    ) -> None:
        # Keep card writes in the source until the directory rename can move them together.
        renames = {plan.target_uri: plan for plan in plans if plan.operation == "rename"}
        if not renames:
            return
        merge_targets = {
            plan.source_uri: plan.target_uri for plan in plans if plan.operation == "merge"
        }
        for operation in operations:
            if len(operation.uris) != 1:
                continue
            target, _, filename = operation.uris[0].rpartition("/")
            plan = renames.get(target)
            if plan is None or plan.memory_type != operation.memory_type:
                continue
            old_card = operation.old_memory_file_content
            source = plan.source_uri
            if old_card:
                source = (old_card.uri or "").rpartition("/")[0]
                if source != plan.source_uri and merge_targets.get(source) != plan.source_uri:
                    continue
            operation.uris = [f"{source}/{filename}"]
            identity = schemas[plan.memory_type].directory_identity_updates(
                source.rsplit("/", 1)[1]
            )
            if old_card:
                for field_name in identity:
                    operation.memory_fields.pop(field_name, None)
            else:
                operation.memory_fields.update(identity)

    async def _updated_uri_for_existing_operation(
        self,
        operation: ResolvedOperation,
        *,
        schema: Any,
        source_uri: str,
    ) -> str:
        """Recompute an existing object's URI after mutable identity-field updates."""
        old_content = operation.old_memory_file_content
        if old_content is None:
            return source_uri

        uri_fields = dict(old_content.extra_fields or {})
        schema_fields = {field.name: field for field in schema.fields}
        identity_field_changed = False
        for field_name in schema.identity_fields(include_peer_id=False):
            field = schema_fields.get(field_name)
            if field is None or field_name not in operation.memory_fields:
                continue
            current_value = (
                old_content.plain_content()
                if field_name == "content"
                else old_content.extra_fields.get(field_name)
            )
            try:
                new_value = await MergeOpFactory.from_field(field).apply(
                    current_value,
                    operation.memory_fields[field_name],
                )
            except Exception:
                new_value = current_value
            if new_value != current_value:
                identity_field_changed = True
            uri_fields[field_name] = new_value
        if not identity_field_changed:
            return source_uri

        prefix = "viking://user/"
        namespace, separator, _ = source_uri.partition("/memories/")
        if not separator or not namespace.startswith(prefix):
            return source_uri
        user_space = namespace.removeprefix(prefix)
        candidate_uri = generate_uri(
            memory_type=schema,
            fields=uri_fields,
            user_space=user_space,
            extract_context=self._extract_context,
        )
        return candidate_uri if candidate_uri != source_uri else source_uri

    def _normalize_delete_ids(self, raw_delete_ids: List[Any]) -> List[DeleteId]:
        delete_ids: List[DeleteId] = []
        for raw in raw_delete_ids:
            try:
                delete_ids.append(DeleteId.model_validate(raw))
            except Exception as e:
                tracer.info(f"Skipping invalid delete_ids item: {raw}, error={e}")
        return delete_ids

    async def finalize_operations(self, operations: ResolvedOperations, raw_links: List) -> None:
        """Register new page_ids and resolve links after refetch is complete.

        Must be called after resolve_operations() and any refetch rounds,
        so that existing files discovered by refetch get 1-99 page_ids
        instead of 100+ IDs from register_new_page_id.
        """
        if not self._link_enabled:
            return

        upsert_operations = operations.upsert_operations

        # URIs are already bound in resolve_operations() before any refetch rounds.
        # finalize_operations only consumes them to register new page_ids and resolve links.
        page_id_map = self._extract_context.page_id_map

        # Register new page_ids (100+) after URI resolution, using LLM-declared page_id
        for op in upsert_operations:
            if op.page_id is not None and op.page_id >= 100:
                for uri in op.uris:
                    page_id_map.register_new_page_id(uri, op.page_id)

        # Resolve links from WikiLink (page_ids) to StoredLink (URIs)
        resolved_links = self._resolve_links(raw_links, upsert_operations)

        operations.resolved_links = resolved_links

    def _resolve_links(self, raw_links: List, upsert_operations: List = None) -> List[StoredLink]:
        """Resolve WikiLinks with page_ids to StoredLinks with URIs.

        Returns a flat list of StoredLink objects. Each link is stored once.
        Links go into from_uri's "links" field; backlinks go into to_uri's "backlinks" field.
        The routing is handled by memory_updater based on which file each link belongs to.
        """
        if not raw_links:
            return []

        op_page_map = {}
        if upsert_operations:
            for op in upsert_operations:
                if op.page_id is None or not op.uris:
                    continue
                op_page_map.setdefault(op.page_id, [])
                for uri in op.uris:
                    if uri not in op_page_map[op.page_id]:
                        op_page_map[op.page_id].append(uri)

        page_id_map = self._extract_context.page_id_map

        if not page_id_map._id_to_uri and not op_page_map:
            return []
        page_uri_map = {page_id: list(uris) for page_id, uris in op_page_map.items()}
        for link in raw_links:
            for page_id in (link.f, link.t):
                if page_id is None:
                    continue
                uri = page_id_map.resolve(page_id)
                if uri and page_id not in op_page_map:
                    page_uri_map.setdefault(page_id, [])
                    if uri not in page_uri_map[page_id]:
                        page_uri_map[page_id].insert(0, uri)

        from openviking.session.memory.utils.link_resolver import resolve_wiki_links

        return resolve_wiki_links(raw_links, page_uri_map)

    def _set_tool_schemas(self, allowed_tools: tuple[str, ...]) -> None:
        self._tool_schemas = [
            tool.to_schema()
            for tool in MEMORY_TOOLS_REGISTRY.values()
            if tool.name in allowed_tools
        ]

    @tracer("extract_loop.execute_tool_calls")
    async def _execute_tool_calls(self, messages, tool_calls, tools_used) -> bool:
        """
        Execute tool calls in parallel.

        Returns:
            True if any tool call returned "Unknown tool" error, indicating
            the model should not receive tools in the next iteration.
        """

        # Execute all tool calls in parallel
        async def execute_single_tool_call(idx: int, tool_call):
            """Execute a single tool call."""
            result = await self.context_provider.execute_tool(tool_call)
            return idx, tool_call, result

        action_tasks = [
            execute_single_tool_call(idx, tool_call) for idx, tool_call in enumerate(tool_calls)
        ]
        results = await asyncio.gather(*action_tasks)

        has_unknown_tool = False

        # Process results and add to messages
        for _idx, tool_call, result in results:
            # Check for unknown tool error
            if isinstance(result, dict) and result.get("error", "").startswith("Unknown tool:"):
                has_unknown_tool = True
            # Skip if arguments is None
            if tool_call.arguments is None:
                logger.debug("memory operation failed stage=%s", "_execute_tool_calls")
                continue

            tools_used.append(
                {
                    "tool_name": tool_call.name,
                    "params": tool_call.arguments,
                    "result": result,
                }
            )

            messages.extend(
                self._output_protocol.render_tool_result_messages(
                    self._output_context,
                    call_id=tool_call.id,
                    tool_name=tool_call.name,
                    params=tool_call.arguments,
                    result=result,
                    source="tool call",
                )
            )

        return has_unknown_tool

    async def _call_llm(
        self, messages: List[Dict[str, Any]]
    ) -> Tuple[Optional[List], Optional[Any]]:
        """
        Call LLM with tools. Returns either tool calls OR final operations.

        Args:
            messages: Message list
            force_final: If True, force model to return final result (not tool calls)

        Returns:
            Tuple of (tool_calls, operations) - one will be None, the other set
        """
        # Call LLM with tools - use tools from strategy. Pass tools=[] (not None)
        # when tools are disabled so backends following the OpenAI backend's
        # `tools is not None` convention still return a VLMResponse carrying
        # finish_reason and usage instead of a bare string.
        tools: Optional[List[Dict[str, Any]]] = []
        tool_choice = None
        if not self._disable_tools_for_iteration and self._tool_schemas:
            tools = self._tool_schemas
            tool_choice = "auto"
        with bind_telemetry_stage("memory_extract"):
            response = await self.vlm.get_completion_async(
                messages=messages,
                tools=tools,
                tool_choice=tool_choice,
                thinking=self.thinking,
                max_tokens=self._effective_max_output_tokens,
            )
        self._last_llm_failure_kind = None
        self._last_llm_failure_content = ""
        self._last_parse_error = None
        # print(f'response={response}')
        # Log cache hit info
        if hasattr(response, "usage") and response.usage:
            usage = response.usage
            prompt_tokens = usage.get("prompt_tokens", 0)
            cached_tokens = (
                usage.get("prompt_tokens_details", {}).get("cached_tokens", 0)
                if isinstance(usage.get("prompt_tokens_details"), dict)
                else 0
            )
            try:
                from openviking.metrics.datasources.cache import CacheEventDataSource

                if int(cached_tokens or 0) > 0:
                    CacheEventDataSource.record_hit("L2")
                else:
                    CacheEventDataSource.record_miss("L2")
            except Exception:
                pass
            if prompt_tokens > 0:
                cache_hit_rate = (cached_tokens / prompt_tokens) * 100
                tracer.info(
                    f"[KVCache] prompt_tokens={prompt_tokens}, cached_tokens={cached_tokens}, cache_hit_rate={cache_hit_rate:.1f}%"
                )
            else:
                tracer.info(
                    f"[KVCache] prompt_tokens={prompt_tokens}, cached_tokens={cached_tokens}"
                )

        # Reject explicit truncation before handling tool calls or parsing:
        # neither a partial tool call nor a parseable program is safe to use.
        # run() treats budget_exhausted as terminal, without a format retry.
        if getattr(response, "finish_reason", None) == "length":
            content = getattr(response, "content", None) or ""
            self._last_llm_failure_kind = "budget_exhausted"
            self._last_llm_failure_content = content
            self._last_parse_error = self._budget_exhausted_error(response, content)
            tracer.set("memory.extraction.parse_error", self._last_parse_error)
            logger.debug("memory response truncated by output budget error_code=budget_exhausted")
            return (None, None)

        # Case 0: Handle string response (when tools are not provided) or None
        if response is None:
            content = ""
        elif isinstance(response, str):
            # When tools=None, VLM returns string instead of VLMResponse
            content = response
        # Case 1: LLM returned tool calls
        elif response.has_tool_calls:
            # Format tool calls nicely for debug logging
            for tc in response.tool_calls:
                tracer.info(f"[assistant tool_call] (id={tc.id}, name={tc.name})")
                tracer.info(f"  {json.dumps(tc.arguments, indent=2, ensure_ascii=False)}")
            return (response.tool_calls, None)
        else:
            # Case 2: VLMResponse without tool calls - get content from response
            content = response.content or ""

        # No tool calls (Case 0 & 2): strip reasoning tags in the text before parsing.
        content = VLMBase._clean_response(content)

        # Parse operations from content
        if content:
            try:
                # print(f'LLM response content: {content}')
                logger.debug("memory response received response_chars=%d", len(content))

                operations, error = self._output_protocol.parse(content, self._output_context)

                if error is not None:
                    failure_kind = (
                        "refusal_text" if _looks_like_canned_refusal(content) else "parse_error"
                    )
                    self._last_llm_failure_kind = failure_kind
                    self._last_llm_failure_content = content
                    self._last_parse_error = error
                    tracer.set("memory.extraction.parse_error", error)
                    # Diagnostic only; the run loop emits the WARNING/ERROR decision.
                    logger.debug(
                        "memory operations parse failed error_code=%s response_chars=%d",
                        failure_kind,
                        len(content),
                    )
                    return (None, None)

                # #3508: a non-conforming response (root JSON list or a legacy
                # envelope like {"memories": [...]} / {"current_status": ...,
                # "memories": [...]}) parses "successfully" but to an *empty*
                # operation set, because the generic parser drops every key not
                # in the dynamic top-level schema fields. Recover the memory
                # items by routing them into the matching memory_type field so
                # they are no longer silently lost. Conforming responses are
                # unaffected: this only fires when the normal parse came back
                # empty despite non-empty content.
                if (
                    operations is not None
                    and callable(getattr(operations, "is_empty", None))
                    and operations.is_empty()
                ):
                    recovered = self._recover_legacy_operations(content)
                    if recovered is not None and not recovered.is_empty():
                        operations = recovered

                return (None, operations)
            except Exception as e:
                self._last_parse_error = str(e)
                tracer.set("memory.extraction.parse_error", self._last_parse_error)
                logger.debug(
                    "memory operations parse failed error_type=%s",
                    type(e).__name__,
                    extra={"error_type": type(e).__name__},
                )

        # Case 3: No tool calls and no parsable operations
        self._last_llm_failure_kind = "empty_response" if not content else "parse_error"
        self._last_llm_failure_content = content or ""
        if not content:
            empty_error = self._output_protocol.describe_empty_response()
            if empty_error:
                self._last_parse_error = empty_error
                tracer.set("memory.extraction.parse_error", empty_error)
        logger.debug(
            "memory response has no operations error_code=%s response_chars=%d",
            self._last_llm_failure_kind,
            len(self._last_llm_failure_content or ""),
        )
        return (None, None)

    def _recover_legacy_operations(self, content: str) -> Optional[Any]:
        """
        Best-effort recovery for non-conforming LLM responses (#3508).

        Local models (e.g. llama.cpp) sometimes return memory items as a root
        JSON list ``[{...}, {...}]`` or wrapped in a legacy envelope
        (``{"memories": [...]}`` / ``{"current_status": ..., "memories": [...]}``)
        instead of the expected per-type operations object
        (``{"entities": [...], "preferences": [...]}``).

        The generic ``parse_json_with_stability`` reduces a root list to its
        first item and filters out every non-top-level key, silently yielding
        empty operations. This method re-routes such items into the matching
        ``memory_type`` field: by item discriminator when several schemas are
        active, or into the single active schema otherwise. It only runs after
        a successful parse produced an empty operation set, so conforming
        responses are unaffected.

        Returns a validated ``StructuredMemoryOperations`` instance, or ``None``
        if the response could not be coerced.
        """
        try:
            import json_repair

            from openviking.session.memory.utils.json_parser import extract_json_content

            raw = json_repair.loads(extract_json_content(content) or content)
        except Exception as exc:
            tracer.info(f"legacy recovery: raw parse failed: {exc}")
            return None

        # Gather a flat list of item dicts.
        if isinstance(raw, dict):
            # If it already carries an expected top-level field *as a list* (the
            # conforming per-type operations shape), the normal path handled it.
            # Only a list value counts — a stray {"entities": "some string"} must
            # NOT short-circuit recovery of a sibling envelope (e.g. "memories").
            if any(isinstance(raw.get(k), list) for k in (self._expected_fields or [])):
                return None
            # Otherwise look for the single list-of-dicts field (e.g. "memories").
            item_lists = [
                v
                for v in raw.values()
                if isinstance(v, list) and v and all(isinstance(x, dict) for x in v)
            ]
            if len(item_lists) != 1:
                return None
            items = item_lists[0]
        elif isinstance(raw, list):
            items = [x for x in raw if isinstance(x, dict)]
        else:
            return None

        if not items:
            return None

        schemas = self.context_provider.get_memory_schemas(self.ctx)
        active_types = [s.memory_type for s in schemas]
        if not active_types or self._operations_model is None:
            return None

        single_type = active_types[0] if len(active_types) == 1 else None
        # Drop keys the target schema does not know (the model uses extra="ignore",
        # but cleaning keeps tracer output readable and avoids surprising merges).
        allowed_fields = {s.memory_type: {f.name for f in s.fields} for s in schemas}

        bucketed: Dict[str, List[Dict[str, Any]]] = {mt: [] for mt in active_types}
        next_page_id = 100
        dropped = 0
        for item in items:
            mt = single_type or self._match_memory_type(item, active_types)
            if mt is None:
                dropped += 1
                continue
            allowed = allowed_fields.get(mt, set())
            clean = {k: v for k, v in item.items() if k in allowed}
            # page_id is required by every item model; legacy items lack it.
            clean.setdefault("page_id", next_page_id)
            next_page_id += 1
            bucketed[mt].append(clean)

        if all(len(v) == 0 for v in bucketed.values()):
            tracer.info(
                f"legacy recovery: no items matched active types {active_types} "
                f"(dropped {dropped})"
            )
            return None

        # Per-item tolerance: validate each item against its target type BEFORE the
        # whole-batch validate. Without this, a single malformed item (e.g. a
        # legacy item missing a required immutable field after key-cleaning) makes
        # model_validate fail the ENTIRE memory_type bucket, losing every valid item
        # alongside it — reproducing the very silent-drop this recovery exists to
        # prevent. Drop only the bad items, keep the good ones.
        for mt in list(bucketed.keys()):
            items = bucketed[mt]
            if not items:
                continue
            item_type = self._get_item_model_type(mt)
            if item_type is None:
                continue
            kept: List[Dict[str, Any]] = []
            for item in items:
                try:
                    item_type.model_validate(item, strict=False)
                    kept.append(item)
                except Exception:
                    dropped += 1
                    tracer.info(
                        f"legacy recovery: dropped malformed {mt} item: {item!r}"
                    )
            bucketed[mt] = kept

        if all(len(v) == 0 for v in bucketed.values()):
            tracer.info(f"legacy recovery: every item failed per-item validation (dropped {dropped})")
            return None

        try:
            recovered = self._operations_model.model_validate(bucketed, strict=False)
        except Exception as exc:
            tracer.info(
                f"legacy recovery: validation failed for { {mt: len(v) for mt, v in bucketed.items() if v} }: {exc}"
            )
            return None

        tracer.info(
            "legacy recovery: routed items into "
            f"{ {mt: len(v) for mt, v in bucketed.items() if v} } (dropped {dropped})"
        )
        return recovered

    def _get_item_model_type(self, memory_type: str) -> Optional[Any]:
        """Return the per-item Pydantic model for a memory_type field, or None.

        The structured operations model stores each memory_type as ``List[FlatModel]``;
        this pulls out ``FlatModel`` so callers can validate items individually
        (used by legacy recovery to tolerate one bad item without losing the batch).
        """
        model = self._operations_model
        if model is None:
            return None
        field = model.model_fields.get(memory_type)
        if field is None:
            return None
        args = getattr(field.annotation, "__args__", ())
        return args[0] if args else None

    @staticmethod
    def _singularize_type(name: str) -> str:
        """Canonicalize a memory_type or discriminator to a singular lowercased form."""
        n = name.strip().lower()
        if n.endswith("ies"):
            return n[:-3] + "y"  # entities -> entity
        if n.endswith("s") and not n.endswith("ss"):
            return n[:-1]  # preferences -> preference, cases -> case
        return n

    def _match_memory_type(
        self, item: Dict[str, Any], active_types: List[str]
    ) -> Optional[str]:
        """
        Map a legacy item's type discriminator to an active ``memory_type``.

        Recognizes the keys ``memory_type`` / ``type`` / ``kind`` and matches
        case-insensitively, tolerating singular vs plural differences
        (``entity`` -> ``entities``, ``preference`` -> ``preferences``).
        Returns ``None`` when no active type matches.
        """
        disc: Optional[str] = None
        for key in ("memory_type", "type", "kind"):
            val = item.get(key)
            if isinstance(val, str) and val.strip():
                disc = val.strip()
                break
        if not disc:
            return None
        disc_norm = self._singularize_type(disc)
        for t in active_types:
            if t.strip().lower() == disc.strip().lower():
                return t
            if self._singularize_type(t) == disc_norm:
                return t
        return None

    async def _check_unread_existing_files(self, operations: ResolvedOperations) -> Dict:
        refetch_uris = {}
        for operation in operations.upsert_operations:
            for uri in operation.uris:
                if uri in self.context_provider.read_file_contents:
                    continue
                try:
                    content = await self.context_provider.execute_tool(
                        ToolCall(id="", name="read", arguments={"uri": uri})
                    )
                    # 读取出错表示文件不存在（error dict 含 "error" key）
                    if isinstance(content, Dict) and "error" in content:
                        continue

                    # execute_tool(MemoryReadTool) 已经返回 parsed dict，直接使用
                    refetch_uris[uri] = content
                except Exception as e:
                    logger.debug(
                        "memory operation failed stage=%s error_type=%s",
                        "_check_unread_existing_files",
                        type(e).__name__,
                        extra={"error_type": type(e).__name__},
                    )
        return refetch_uris

    def _add_format_error_message(self, messages: List[Dict[str, Any]]) -> None:
        """Add format error guidance message to prompt."""
        messages.append(
            {
                "role": "user",
                "content": self._output_protocol.render_format_retry(self._last_parse_error),
            }
        )

    def _build_final_operations_instruction(self) -> str:
        """Build schema-aware final-iteration instructions for the LLM."""
        return self._output_protocol.render_final_instruction(self._output_context)

    async def _validate_patch_operations(
        self,
        operations: ResolvedOperations,
    ) -> List[Dict[str, Any]]:
        from openviking.session.memory.merge_op.base import (
            DeleteBlock,
            SearchReplaceBlock,
            StrPatch,
        )
        from openviking.session.memory.merge_op.patch_handler import unescape_markers

        def field_value(memory_file: MemoryFile, field_name: str) -> str:
            value = (
                memory_file.plain_content()
                if field_name == "content"
                else memory_file.extra_fields.get(field_name)
            )
            # Other memory types can use the same field name for non-string data.
            return value if isinstance(value, str) else ""

        errors = []
        patch_op = PatchOp(FieldType.STRING)
        read_files = self.context_provider.read_file_contents or {}
        for operation in operations.upsert_operations:
            if operation.old_memory_file_content is None:
                continue
            target_uri = (
                operation.uris[0] if operation.uris else operation.old_memory_file_content.uri
            )
            for field_name, patch_value in operation.memory_fields.items():
                blocks = []
                if isinstance(patch_value, StrPatch):
                    blocks = patch_value.blocks
                elif isinstance(patch_value, dict) and "blocks" in patch_value:
                    for raw_block in patch_value.get("blocks", []):
                        if isinstance(raw_block, (SearchReplaceBlock, DeleteBlock)):
                            blocks.append(raw_block)
                        elif isinstance(raw_block, dict):
                            blocks.extend(StrPatch.model_validate({"blocks": [raw_block]}).blocks)
                if not blocks:
                    continue
                working_content = field_value(operation.old_memory_file_content, field_name)
                for block_index, block in enumerate(blocks, start=1):
                    search = block.search or ""
                    if not search or search == block.replace:
                        continue
                    effective_search = unescape_markers(search)
                    match_count = working_content.count(effective_search)
                    apply_failed = False
                    try:
                        applied_content = await patch_op.apply(
                            working_content,
                            StrPatch(blocks=[block]),
                        )
                    except Exception:
                        apply_failed = True
                        applied_content = working_content
                    if applied_content != working_content:
                        working_content = applied_content
                        continue
                    if match_count > 1:
                        reason = "non_unique"
                    elif match_count == 0:
                        reason = "not_found"
                    elif apply_failed:
                        reason = "apply_error"
                    else:
                        reason = "not_applied"
                    found_in = [
                        uri
                        for uri, memory_file in read_files.items()
                        if uri != target_uri and search in field_value(memory_file, field_name)
                    ]
                    errors.append(
                        {
                            "uri": target_uri,
                            "page_id": operation.page_id,
                            "field": field_name,
                            "block_index": block_index,
                            "search": search,
                            "reason": reason,
                            "match_count": match_count,
                            "found_in_other_uris": found_in,
                        }
                    )
                    break
        if errors:
            tracer.info(f"String patch validation failed before apply: {errors}")
        return errors

    def _build_patch_repair_instruction(self, patch_errors: List[Dict[str, Any]]) -> str:
        return self._output_protocol.render_patch_repair(patch_errors)

    async def _add_refetch_results_to_messages(
        self,
        messages: List[Dict[str, Any]],
        refetch_uris: Dict[str, Any],
    ) -> None:
        """Add existing file content as read tool results to messages."""
        # Calculate call_id based on existing tool messages
        call_id_seq = len([m for m in messages if m.get("role") == "tool"]) + 1000
        for uri, parsed in refetch_uris.items():
            messages.extend(
                self._output_protocol.render_tool_result_messages(
                    self._output_context,
                    call_id=call_id_seq,
                    tool_name="read",
                    params={"uri": uri},
                    result=parsed,
                    source="automatic read",
                )
            )
            call_id_seq += 1

        # Add reminder message for the model
        instruction = (
            "Note: The files above were automatically read because they exist and you didn't "
            "read them before deciding to write. Please consider the existing content when "
            "making write decisions. You can now output updated operations."
        )
        if self._output_context.supports_directory_merges:
            instruction += " Return only ordinary card operations for this revision."
        messages.append(
            {
                "role": "user",
                "content": instruction,
            }
        )
