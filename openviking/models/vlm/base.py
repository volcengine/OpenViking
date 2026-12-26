# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""VLM base interface and abstract classes"""

import re
from abc import ABC, abstractmethod
from collections.abc import Iterator
from contextlib import contextmanager
from contextvars import ContextVar
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, AsyncIterator, Callable, Dict, List, Literal, Optional, Union

from openviking.models.model_error import ModelErrorKind, chat_finish_error, model_error_kind
from openviking.observability.provider_usage import failure_facts, missing_usage, provider_facts
from openviking.telemetry import tracer
from openviking.utils.exceptions import AllCredentialsFailedError
from openviking.utils.model_retry import (
    OrderedCredentialSwitcher,
    PrimaryBackupSwitcher,
    extract_metric_error_code,
)
from openviking_cli.utils import get_logger

from .token_usage import TokenUsageTracker

_THINK_TAG_RE = re.compile(r"<think>[\s\S]*?</think>")
logger = get_logger(__name__)

_usage_error_code: ContextVar[str] = ContextVar("vlm_usage_error_code", default="OK")

ToolResultMediaMode = Literal["native", "user_message"]


@contextmanager
def bind_vlm_usage_error(error: Exception | None) -> Iterator[None]:
    """Make the call outcome available to metrics through legacy usage hooks."""
    token = _usage_error_code.set(extract_metric_error_code(error) if error is not None else "OK")
    try:
        yield
    finally:
        _usage_error_code.reset(token)


def _common_tool_result_media_mode(backends: List["VLMBase"]) -> ToolResultMediaMode | None:
    """Use tool images only for all-native chains; otherwise use user images."""
    modes = []
    for backend in backends:
        capability = getattr(backend, "tool_result_media_mode", None)
        modes.append(capability() if callable(capability) else None)
    return "native" if modes and all(mode == "native" for mode in modes) else "user_message"


class UnsupportedMediaInputError(RuntimeError):
    """Raised when a VLM backend cannot process an audio or video input."""


@dataclass
class ToolCall:
    """Single tool call from LLM."""

    id: str
    name: str
    arguments: Dict[str, Any]


@dataclass
class VLMResponse:
    """VLM response that supports both text content and tool calls."""

    content: Optional[str] = None
    tool_calls: List[ToolCall] = field(default_factory=list)
    finish_reason: str = "stop"  # stop, tool_calls, length, error
    usage: Dict[str, int] = field(
        default_factory=dict
    )  # prompt_tokens, completion_tokens, total_tokens
    reasoning_content: Optional[str] = (
        None  # For thinking process (doubao thinking, deepseek r1, etc.)
    )

    @property
    def has_tool_calls(self) -> bool:
        """Check if response contains tool calls."""
        return len(self.tool_calls) > 0

    def __str__(self) -> str:
        """String representation for backward compatibility - returns content."""
        return self.content or ""


class VLMBase(ABC):
    """VLM base abstract class"""

    _default_usage_model = "unknown"

    def __init__(self, config: Dict[str, Any]):
        self.config = config
        self.cost_bearer = config.get("cost_bearer")
        self.provider = config.get("provider", "openai")
        self.model = config.get("model")
        self.api_key = config.get("api_key")
        self.api_base = config.get("api_base")
        self.temperature = config.get("temperature")
        self.max_retries = config.get("max_retries", 3)
        self.timeout = config.get("timeout", 600.0)
        self.max_tokens = config.get("max_tokens")
        self.extra_headers = config.get("extra_headers")
        self.extra_request_body = dict(config.get("extra_request_body") or {})
        self.thinking = config.get("thinking", False)

        # Token usage tracking
        self._token_tracker = TokenUsageTracker()

    @abstractmethod
    def get_completion(
        self,
        prompt: str = "",
        thinking: Optional[bool] = None,
        tools: Optional[List[Dict[str, Any]]] = None,
        tool_choice: Optional[str] = None,
        messages: Optional[List[Dict[str, Any]]] = None,
    ) -> Union[str, VLMResponse]:
        """Get text completion

        Args:
            prompt: Text prompt (used if messages not provided)
            thinking: Whether to enable thinking mode
            tools: Optional list of tool definitions in OpenAI function format
            tool_choice: Optional tool choice mode ("auto", "none", or specific tool name)
            messages: Optional list of message dicts (takes precedence over prompt)

        Returns:
            str if no tools provided, VLMResponse if tools provided
        """
        pass

    @abstractmethod
    async def get_completion_async(
        self,
        prompt: str = "",
        thinking: Optional[bool] = None,
        tools: Optional[List[Dict[str, Any]]] = None,
        tool_choice: Optional[str] = None,
        messages: Optional[List[Dict[str, Any]]] = None,
        max_tokens: Optional[int] = None,
        reasoning_effort: Optional[str] = None,
    ) -> Union[str, VLMResponse]:
        """Get text completion asynchronously

        Args:
            prompt: Text prompt (used if messages not provided)
            thinking: Whether to enable thinking mode
            tools: Optional list of tool definitions in OpenAI function format
            tool_choice: Optional tool choice mode ("auto", "none", or specific tool name)
            messages: Optional list of message dicts (takes precedence over prompt)
            max_tokens: Optional per-call output cap; overrides the configured value

        Returns:
            str if no tools provided, VLMResponse if tools provided
        """
        pass

    @abstractmethod
    def get_vision_completion(
        self,
        prompt: str = "",
        images: Optional[List[Union[str, Path, bytes]]] = None,
        thinking: Optional[bool] = None,
        tools: Optional[List[Dict[str, Any]]] = None,
        tool_choice: Optional[str] = None,
        messages: Optional[List[Dict[str, Any]]] = None,
    ) -> Union[str, VLMResponse]:
        """Get vision completion

        Args:
            prompt: Text prompt (used if messages not provided)
            images: List of images (used if messages not provided)
            thinking: Whether to enable thinking mode
            tools: Optional list of tool definitions in OpenAI function format
            tool_choice: Optional tool choice mode ("auto", "none", or specific tool name)
            messages: Optional list of message dicts (takes precedence over prompt/images)

        Returns:
            str if no tools provided, VLMResponse if tools provided
        """
        pass

    @abstractmethod
    async def get_vision_completion_async(
        self,
        prompt: str = "",
        images: Optional[List[Union[str, Path, bytes]]] = None,
        thinking: Optional[bool] = None,
        tools: Optional[List[Dict[str, Any]]] = None,
        tool_choice: Optional[str] = None,
        messages: Optional[List[Dict[str, Any]]] = None,
    ) -> Union[str, VLMResponse]:
        """Get vision completion asynchronously

        Args:
            prompt: Text prompt (used if messages not provided)
            images: List of images (used if messages not provided)
            thinking: Whether to enable thinking mode
            tools: Optional list of tool definitions in OpenAI function format
            tool_choice: Optional tool choice mode ("auto", "none", or specific tool name)
            messages: Optional list of message dicts (takes precedence over prompt/images)

        Returns:
            str if no tools provided, VLMResponse if tools provided
        """
        pass

    def tool_result_media_mode(self) -> ToolResultMediaMode | None:
        """Declare image transport, independently of a model's vision capability."""
        return None

    def supports_media(
        self,
        *,
        media_type: str,
        filename: str,
        size_bytes: int,
    ) -> bool:
        """Return whether this backend can process the specified media input."""
        del media_type, filename, size_bytes
        return False

    async def get_media_completion_async(
        self,
        *,
        prompt: str,
        media_path: Path,
        filename: str,
        media_type: str,
    ) -> str:
        """Understand one audio or video file asynchronously."""
        del prompt, media_path, filename, media_type
        raise UnsupportedMediaInputError(
            f"VLM provider {self.provider!r} does not support audio/video inputs"
        )

    @staticmethod
    def _clean_response(content: str) -> str:
        """Strip reasoning tags (e.g. ``<think>...</think>``) from model output."""
        return _THINK_TAG_RE.sub("", content).strip()

    def is_available(self) -> bool:
        """Check if available"""
        return self.api_key is not None or self.api_base is not None

    # Token usage tracking methods
    def update_token_usage(
        self,
        model_name: str,
        provider: str,
        prompt_tokens: Optional[int],
        completion_tokens: Optional[int],
        duration_seconds: float = 0.0,
        prompt_cached_tokens: int = 0,
        completion_reasoning_tokens: int = 0,
        *,
        response: Any = None,
    ) -> None:
        """Update token usage

        Args:
            model_name: Model name
            provider: Provider name (openai, volcengine)
            prompt_tokens: Number of prompt tokens
            completion_tokens: Number of completion tokens
            duration_seconds: Wall-clock duration of the VLM call in seconds
            prompt_cached_tokens: Number of cached prompt tokens from provider usage details
            completion_reasoning_tokens: Number of reasoning completion tokens from provider usage details
        """
        from openviking.utils.model_aimd import record_model_request

        record_model_request(
            model_name=model_name,
            provider=provider,
            duration_seconds=duration_seconds,
            input_tokens=prompt_tokens,
            output_tokens=completion_tokens,
            cached_input_tokens=prompt_cached_tokens,
            reasoning_output_tokens=completion_reasoning_tokens,
            max_tokens=getattr(self, "max_tokens", None),
            error_code=_usage_error_code.get(),
        )
        self._token_tracker.update(
            model_name=model_name,
            provider=provider,
            prompt_tokens=prompt_tokens or 0,
            completion_tokens=completion_tokens or 0,
        )
        # Operation-level telemetry aggregation (no-op when telemetry is disabled).
        try:
            from openviking.telemetry import get_current_telemetry, get_current_telemetry_stage

            telemetry = get_current_telemetry()
            stage = get_current_telemetry_stage() or "vlm"
            telemetry.add_token_usage(
                prompt_tokens or 0,
                completion_tokens or 0,
                stage=stage,
                prompt_cached_tokens=max(int(prompt_cached_tokens), 0),
                completion_reasoning_tokens=max(int(completion_reasoning_tokens), 0),
            )
        except Exception as e:
            # Telemetry must never break model inference.
            logger.info(
                "vlm telemetry unavailable; continuing without observation error_type=%s degraded=true",
                type(e).__name__,
                extra={"error_type": type(e).__name__, "degraded": True},
            )

        # Record the VLM call in Prometheus metrics (if enabled).
        try:
            from openviking.metrics.datasources import VLMEventDataSource
            from openviking.observability.context import get_root_observability_context
            from openviking.telemetry import get_ingestion_source_type

            root_context = get_root_observability_context()

            VLMEventDataSource.record_call(
                provider=str(provider),
                provider_usage=provider_facts(self, response),
                model_name=str(model_name),
                duration_seconds=float(duration_seconds),
                prompt_tokens=None if prompt_tokens is None else int(prompt_tokens),
                completion_tokens=None if completion_tokens is None else int(completion_tokens),
                error_code=_usage_error_code.get(),
                account_id=root_context.account_id if root_context is not None else None,
                source_type=get_ingestion_source_type(),
                cost_bearer=self.cost_bearer,
            )
        except Exception as e:
            # Metrics must never break model inference.
            logger.info(
                "vlm metrics unavailable; continuing without observation error_type=%s degraded=true",
                type(e).__name__,
                extra={"error_type": type(e).__name__, "degraded": True},
            )

    def record_failed_call(self, *, duration_seconds: float, error: Exception) -> None:
        """Record one failed provider request attempt without token usage."""
        from openviking.utils.model_aimd import record_model_request

        record_model_request(
            model_name=self.model or "unknown",
            provider=self.provider,
            duration_seconds=duration_seconds,
            max_tokens=getattr(self, "max_tokens", None),
            error=error,
            error_code=extract_metric_error_code(error),
        )
        try:
            from openviking.metrics.datasources import VLMEventDataSource
            from openviking.observability.context import get_root_observability_context

            root_context = get_root_observability_context()
            VLMEventDataSource.record_call(
                provider=str(self.provider),
                provider_usage=failure_facts(self),
                model_name=str(self.model or "unknown"),
                duration_seconds=max(float(duration_seconds), 0.0),
                prompt_tokens=None,
                completion_tokens=None,
                error_code=extract_metric_error_code(error),
                cost_bearer=self.cost_bearer,
                account_id=root_context.account_id if root_context is not None else None,
            )
        except Exception as metrics_error:
            logger.info(
                "vlm metrics unavailable; continuing without observation error_type=%s degraded=true",
                type(metrics_error).__name__,
                extra={"error_type": type(metrics_error).__name__, "degraded": True},
            )

    @property
    def token_tracker(self):
        """Public accessor for this instance's token usage tracker."""
        return self._token_tracker

    def get_token_usage(self) -> Dict[str, Any]:
        """Get token usage

        Returns:
            Dict[str, Any]: Token usage dictionary
        """
        return self._token_tracker.to_dict()

    def reset_token_usage(self) -> None:
        """Reset token usage"""
        self._token_tracker.reset()

    def close(self) -> None:
        """Release provider resources, if any."""

    def _handle_chat_completion(self, response, duration_seconds: float) -> None:
        """Account for provider usage and surface a filtered choice before parsing it."""
        choices = getattr(response, "choices", None)
        finish_reason = getattr(choices[0], "finish_reason", None) if choices else None
        error = chat_finish_error(finish_reason, self.provider)
        usage = getattr(response, "usage", None)
        if usage:
            tracer.info(f"response.usage={usage}")
            prompt_details = getattr(usage, "prompt_tokens_details", None)
            completion_details = getattr(usage, "completion_tokens_details", None)
            with bind_vlm_usage_error(error):
                self.update_token_usage(
                    model_name=self.model or self._default_usage_model,
                    response=response,
                    provider=self.provider,
                    prompt_tokens=usage.prompt_tokens,
                    completion_tokens=usage.completion_tokens,
                    duration_seconds=duration_seconds,
                    prompt_cached_tokens=getattr(prompt_details, "cached_tokens", 0) or 0,
                    completion_reasoning_tokens=getattr(completion_details, "reasoning_tokens", 0)
                    or 0,
                )
        elif error:
            self.record_failed_call(duration_seconds=duration_seconds, error=error)
        else:
            missing_usage(self, response, duration_seconds=duration_seconds)
        if error:
            raise error

    def _extract_content_from_response(self, response) -> str:
        if isinstance(response, str):
            return response
        return response.choices[0].message.content or ""


class VLMFactory:
    """VLM factory class, creates corresponding VLM instance based on config"""

    @staticmethod
    def _create_provider(config: Dict[str, Any]) -> VLMBase:
        """Create one concrete VLM provider without an outer retry decorator.

        Args:
            config: VLM config, must contain 'provider' field

        Returns:
            VLMBase: VLM instance

        Raises:
            ValueError: If provider is not supported
            ImportError: If related dependencies are not installed
        """
        provider = (config.get("provider") or config.get("backend") or "openai").lower()

        if provider == "volcengine":
            from .backends.volcengine_vlm import VolcEngineVLM

            return VolcEngineVLM(config)

        elif provider in ("openai", "azure"):
            from .backends.openai_vlm import OpenAIVLM

            return OpenAIVLM(config)

        elif provider == "openai-codex":
            from .backends.codex_vlm import CodexVLM

            return CodexVLM(config)

        elif provider == "kimi":
            from .backends.kimi_vlm import KimiVLM

            return KimiVLM(config)

        elif provider == "glm":
            from .backends.glm_vlm import GLMVLM

            return GLMVLM(config)

        else:
            from .backends.litellm_vlm import LiteLLMVLMProvider

            return LiteLLMVLMProvider(config)

    @staticmethod
    def create(config: Dict[str, Any]) -> VLMBase:
        """Create one VLM target with the standard retry owner."""
        from .retry_vlm import RetryVLM

        return RetryVLM(VLMFactory._create_provider(config))


def _annotate_vlm_error(exc: Exception, vlm_instance: "VLMBase") -> None:
    """Attach model and api_base info to an exception for better error diagnostics.

    The info is attached as attributes on the exception object so that upstream
    error mapping (e.g. error_mapping.py) can include them in the user-facing
    message, making it clear which model endpoint triggered the failure.
    """
    try:
        if not hasattr(exc, "_vlm_model"):
            model = getattr(vlm_instance, "model", None)
            if model:
                exc._vlm_model = model
        if not hasattr(exc, "_vlm_api_base"):
            api_base = getattr(vlm_instance, "api_base", None)
            if api_base:
                exc._vlm_api_base = api_base
    except Exception:
        # Never let annotation break the original error path
        pass


class FailoverVLM(VLMBase):
    """VLM wrapper that provides failover to a backup VLM instance.

    When the primary VLM instance fails with permanent or quota errors,
    this wrapper will automatically switch to using the backup VLM instance.
    After 10 minutes or 50 requests, it will attempt to failback to primary.
    """

    def __init__(
        self,
        primary: VLMBase,
        backup: VLMBase,
        failback_timeout_seconds: float = 600.0,  # 10 minutes
        failback_request_count: int = 50,
    ):
        """Initialize FailoverVLM with primary and backup VLM instances.

        Args:
            primary: The primary VLM instance to use first
            backup: The backup VLM instance to use when primary fails
            failback_timeout_seconds: Time after which to attempt failback to primary
            failback_request_count: Number of backup requests after which to attempt failback
        """
        # Use a dummy config since we're wrapping existing instances
        config = {
            "model": primary.model,
            "provider": primary.provider,
        }
        super().__init__(config)

        self.primary = primary
        self.backup = backup
        self._logger = get_logger(__name__)
        self._switcher = PrimaryBackupSwitcher(
            failback_timeout_seconds=failback_timeout_seconds,
            failback_request_count=failback_request_count,
        )

    def tool_result_media_mode(self) -> ToolResultMediaMode | None:
        return _common_tool_result_media_mode([self.primary, self.backup])

    def _get_completion_with_failover(self, method_name: str, *args, **kwargs):
        """Execute a VLM method with failover support.

        Args:
            method_name: Name of the method to call on VLM instances
            *args: Positional arguments to pass to the method
            **kwargs: Keyword arguments to pass to the method

        Returns:
            The result from the VLM method

        Raises:
            The last exception encountered if both primary and backup fail
        """
        last_error = None

        # Try primary if we should
        if self._switcher.should_try_primary():
            try:
                method = getattr(self.primary, method_name)
                result = method(*args, **kwargs)
                self._switcher.record_primary_success()
                return result
            except Exception as e:
                _annotate_vlm_error(e, self.primary)
                last_error = e
                if self._switcher.record_primary_failure(e):
                    # Switched to backup, continue to try backup
                    pass
                else:
                    # Not a failover-worthy error, re-raise
                    raise

        # Try backup
        try:
            self._switcher.record_backup_request()
            method = getattr(self.backup, method_name)
            return method(*args, **kwargs)
        except Exception as e:
            _annotate_vlm_error(e, self.backup)
            last_error = e
            raise last_error

    async def _get_completion_with_failover_async(self, method_name: str, *args, **kwargs):
        """Execute an async VLM method with failover support.

        Args:
            method_name: Name of the async method to call on VLM instances
            *args: Positional arguments to pass to the method
            **kwargs: Keyword arguments to pass to the method

        Returns:
            The result from the async VLM method

        Raises:
            The last exception encountered if both primary and backup fail
        """
        last_error = None

        # Try primary if we should
        if self._switcher.should_try_primary():
            try:
                method = getattr(self.primary, method_name)
                result = await method(*args, **kwargs)
                self._switcher.record_primary_success()
                return result
            except Exception as e:
                _annotate_vlm_error(e, self.primary)
                last_error = e
                if self._switcher.record_primary_failure(e):
                    # Switched to backup, continue to try backup
                    pass
                else:
                    # Not a failover-worthy error, re-raise
                    raise

        # Try backup
        try:
            self._switcher.record_backup_request()
            method = getattr(self.backup, method_name)
            return await method(*args, **kwargs)
        except Exception as e:
            _annotate_vlm_error(e, self.backup)
            last_error = e
            raise last_error

    async def stream_with_failover(
        self,
        stream_factory: Callable[[VLMBase], AsyncIterator[Any]],
    ) -> AsyncIterator[Any]:
        """Stream from the active backend and fail over before output starts.

        Once an item has been yielded, replaying the request through another
        backend would duplicate visible output.  Errors after that point are
        therefore propagated to the caller instead of triggering failover.
        """
        last_error = None

        if self._switcher.should_try_primary():
            emitted = False
            try:
                async for item in stream_factory(self.primary):
                    emitted = True
                    yield item
                self._switcher.record_primary_success()
                return
            except Exception as exc:
                _annotate_vlm_error(exc, self.primary)
                last_error = exc
                if emitted or not self._switcher.record_primary_failure(exc):
                    raise

        emitted = False
        try:
            self._switcher.record_backup_request()
            async for item in stream_factory(self.backup):
                emitted = True
                yield item
            return
        except Exception as exc:
            _annotate_vlm_error(exc, self.backup)
            last_error = exc
            raise last_error

    def get_completion(
        self,
        prompt: str = "",
        thinking: bool = False,
        tools: Optional[List[Dict[str, Any]]] = None,
        tool_choice: Optional[str] = None,
        messages: Optional[List[Dict[str, Any]]] = None,
    ) -> Union[str, VLMResponse]:
        """Get text completion with failover support."""
        return self._get_completion_with_failover(
            "get_completion",
            prompt=prompt,
            thinking=thinking,
            tools=tools,
            tool_choice=tool_choice,
            messages=messages,
        )

    async def get_completion_async(
        self,
        prompt: str = "",
        thinking: bool = False,
        tools: Optional[List[Dict[str, Any]]] = None,
        tool_choice: Optional[str] = None,
        messages: Optional[List[Dict[str, Any]]] = None,
        max_tokens: Optional[int] = None,
        reasoning_effort: Optional[str] = None,
    ) -> Union[str, VLMResponse]:
        """Get text completion asynchronously with failover support."""
        return await self._get_completion_with_failover_async(
            "get_completion_async",
            prompt=prompt,
            thinking=thinking,
            tools=tools,
            tool_choice=tool_choice,
            messages=messages,
            max_tokens=max_tokens,
            reasoning_effort=reasoning_effort,
        )

    def get_vision_completion(
        self,
        prompt: str = "",
        images: Optional[List[Union[str, Path, bytes]]] = None,
        thinking: bool = False,
        tools: Optional[List[Dict[str, Any]]] = None,
        tool_choice: Optional[str] = None,
        messages: Optional[List[Dict[str, Any]]] = None,
    ) -> Union[str, VLMResponse]:
        """Get vision completion with failover support."""
        return self._get_completion_with_failover(
            "get_vision_completion",
            prompt=prompt,
            images=images,
            thinking=thinking,
            tools=tools,
            tool_choice=tool_choice,
            messages=messages,
        )

    async def get_vision_completion_async(
        self,
        prompt: str = "",
        images: Optional[List[Union[str, Path, bytes]]] = None,
        thinking: bool = False,
        tools: Optional[List[Dict[str, Any]]] = None,
        tool_choice: Optional[str] = None,
        messages: Optional[List[Dict[str, Any]]] = None,
    ) -> Union[str, VLMResponse]:
        """Get vision completion asynchronously with failover support."""
        return await self._get_completion_with_failover_async(
            "get_vision_completion_async",
            prompt=prompt,
            images=images,
            thinking=thinking,
            tools=tools,
            tool_choice=tool_choice,
            messages=messages,
        )

    def supports_media(
        self,
        *,
        media_type: str,
        filename: str,
        size_bytes: int,
    ) -> bool:
        return any(
            vlm.supports_media(
                media_type=media_type,
                filename=filename,
                size_bytes=size_bytes,
            )
            for vlm in (self.primary, self.backup)
        )

    async def get_media_completion_async(
        self,
        *,
        prompt: str,
        media_path: Path,
        filename: str,
        media_type: str,
    ) -> str:
        size_bytes = media_path.stat().st_size if media_path.exists() else 0
        kwargs = {
            "prompt": prompt,
            "media_path": media_path,
            "filename": filename,
            "media_type": media_type,
        }
        primary_supported = self.primary.supports_media(
            media_type=media_type,
            filename=filename,
            size_bytes=size_bytes,
        )
        backup_supported = self.backup.supports_media(
            media_type=media_type,
            filename=filename,
            size_bytes=size_bytes,
        )
        last_error = None

        if primary_supported and (not backup_supported or self._switcher.should_try_primary()):
            try:
                result = await self.primary.get_media_completion_async(**kwargs)
                self._switcher.record_primary_success()
                return result
            except Exception as error:
                _annotate_vlm_error(error, self.primary)
                last_error = error
                if not backup_supported or not self._switcher.record_primary_failure(error):
                    raise

        if backup_supported:
            try:
                self._switcher.record_backup_request()
                return await self.backup.get_media_completion_async(**kwargs)
            except Exception as error:
                _annotate_vlm_error(error, self.backup)
                raise

        if last_error is not None:
            raise last_error
        raise UnsupportedMediaInputError(
            f"No configured VLM supports {media_type} input {filename!r}"
        )

    @property
    def is_using_backup(self) -> bool:
        """Check if currently using the backup VLM instance."""
        return self._switcher.is_using_backup

    @property
    def _active_vlm(self) -> VLMBase:
        """Get the currently active VLM instance."""
        return self.backup if self._switcher.is_using_backup else self.primary

    def update_token_usage(
        self,
        model_name: str,
        provider: str,
        prompt_tokens: int,
        completion_tokens: int,
        duration_seconds: float = 0.0,
    ) -> None:
        """Update token usage for the currently active instance."""
        self._active_vlm.update_token_usage(
            model_name=model_name,
            provider=provider,
            prompt_tokens=prompt_tokens,
            completion_tokens=completion_tokens,
            duration_seconds=duration_seconds,
        )

    def get_token_usage(self) -> Dict[str, Any]:
        """Get combined token usage from both primary and backup instances."""
        from openviking.models.vlm.token_usage import TokenUsageTracker

        primary_tracker = self.primary.token_tracker
        backup_tracker = self.backup.token_tracker
        if primary_tracker is backup_tracker:
            return primary_tracker.to_dict()
        merged_tracker = TokenUsageTracker.merge(primary_tracker, backup_tracker)
        return merged_tracker.to_dict()

    def reset_token_usage(self) -> None:
        """Reset token usage for both primary and backup instances."""
        self.primary.reset_token_usage()
        self.backup.reset_token_usage()

    def close(self) -> None:
        """Close both provider instances."""
        self.primary.close()
        self.backup.close()


class MultiCredentialVLM(VLMBase):
    """VLM wrapper that provides failover across multiple ordered credentials.

    When a credential fails with quota_exceeded or permanent errors, this wrapper
    automatically advances to the next credential in the list. After failback thresholds
    are met, it attempts to move back to a higher-priority credential.

    Credentials are tried in order (index 0 is highest priority).
    """

    def __init__(
        self,
        vlm_instances: List[VLMBase],
        credential_ids: List[str],
        failback_timeout_seconds: float = 600.0,  # 10 minutes
        failback_request_count: int = 50,
        context_windows: Optional[List[Optional[int]]] = None,
    ):
        """Initialize MultiCredentialVLM with multiple VLM instances.

        Args:
            vlm_instances: List of VLM instances in priority order (0 is highest)
            credential_ids: List of credential IDs corresponding to the VLM instances
            failback_timeout_seconds: Time after which to attempt failback
            failback_request_count: Number of requests after which to attempt failback
            context_windows: Optional declared total context sizes, in credential order
        """
        if not vlm_instances:
            raise ValueError("At least one VLM instance is required")
        if len(vlm_instances) != len(credential_ids):
            raise ValueError("vlm_instances and credential_ids must have the same length")
        if context_windows is not None:
            if len(context_windows) != len(vlm_instances):
                raise ValueError("context_windows and vlm_instances must have the same length")
            if any(
                window is not None and (type(window) is not int or window <= 0)
                for window in context_windows
            ):
                raise ValueError("context_windows must contain positive integers or None")

        # Expose the common runtime behavior expected by callers that inspect
        # the wrapper as a VLMBase. Provider-specific identity remains on each
        # credential instance.
        first = vlm_instances[0]
        configured_token_limits = [
            instance.max_tokens
            for instance in vlm_instances
            if isinstance(instance.max_tokens, int)
        ]
        config = {
            "model": first.model,
            "provider": first.provider,
            "temperature": first.temperature,
            "max_retries": first.max_retries,
            "timeout": first.timeout,
            "max_tokens": (min(configured_token_limits) if configured_token_limits else None),
            "thinking": first.thinking,
        }
        super().__init__(config)

        self._vlm_instances = vlm_instances
        self._credential_ids = credential_ids
        self._context_windows = (
            list(context_windows) if context_windows is not None else [None] * len(vlm_instances)
        )
        self._logger = get_logger(__name__)
        self._switcher = OrderedCredentialSwitcher(
            n=len(vlm_instances),
            failback_timeout_seconds=failback_timeout_seconds,
            failback_request_count=failback_request_count,
        )

    def tool_result_media_mode(self) -> ToolResultMediaMode | None:
        return _common_tool_result_media_mode(self._vlm_instances)

    def _get_completion_with_failover(self, method_name: str, *args, **kwargs):
        """Execute a VLM method with multi-credential failover support.

        Args:
            method_name: Name of the method to call on VLM instances
            *args: Positional arguments to pass to the method
            **kwargs: Keyword arguments to pass to the method

        Returns:
            The result from the VLM method

        Raises:
            AllCredentialsFailedError if all credentials fail
        """
        aggregated_errors = []
        window_floor = None
        overflow_index = -1
        overflow_error = None
        tried_larger_credential = False
        active_overflow = False

        # Start from the current (possibly failed-back) active credential, then
        # cycle through the whole ring once. This means an unavailable active
        # credential (e.g. the last one) does not block the request: a working
        # credential found this cycle serves it and becomes the new active one
        # (fast failover). The slow, sticky failback to higher priority is still
        # handled by maybe_failback() across requests.
        start = self._switcher.maybe_failback()
        n = self._switcher.n

        for offset in range(n):
            idx = (start + offset) % n
            credential_id = self._credential_ids[idx]
            vlm_instance = self._vlm_instances[idx]
            if window_floor is not None:
                window = self._context_windows[idx]
                if idx <= overflow_index or window is None or window <= window_floor:
                    continue
                tried_larger_credential = True

            try:
                method = getattr(vlm_instance, method_name)
                result = method(*args, **kwargs)
                if not active_overflow:
                    self._switcher.commit_success(idx)
                return result
            except Exception as exc:
                _annotate_vlm_error(exc, vlm_instance)
                kind = model_error_kind(exc)

                if kind is ModelErrorKind.INPUT_TOO_LARGE:
                    window = self._context_windows[idx]
                    if window is None:
                        raise
                    overflow_error = overflow_error or exc
                    window_floor = window
                    overflow_index = idx
                    if idx == start:
                        active_overflow = True
                elif self._switcher.is_fail_fast(kind):
                    # Other request-level failures cannot be resolved by a
                    # different credential; preserve the original exception.
                    raise
                aggregated_errors.append((credential_id, kind, exc, idx))

                self._logger.info(
                    "vlm credential attempt failed credential_index=%d attempt=%d/%d error_code=%s",
                    idx,
                    offset + 1,
                    n,
                    kind.value,
                    extra={"error_code": kind.value},
                )

        if overflow_error is not None and not tried_larger_credential:
            raise overflow_error
        raise AllCredentialsFailedError(aggregated_errors)

    async def _get_completion_with_failover_async(self, method_name: str, *args, **kwargs):
        """Execute an async VLM method with multi-credential failover support.

        Args:
            method_name: Name of the async method to call on VLM instances
            *args: Positional arguments to pass to the method
            **kwargs: Keyword arguments to pass to the method

        Returns:
            The result from the async VLM method

        Raises:
            AllCredentialsFailedError if all credentials fail
        """
        aggregated_errors = []
        window_floor = None
        overflow_index = -1
        overflow_error = None
        tried_larger_credential = False
        active_overflow = False

        # See the sync variant for the ring-traversal rationale.
        start = self._switcher.maybe_failback()
        n = self._switcher.n

        for offset in range(n):
            idx = (start + offset) % n
            credential_id = self._credential_ids[idx]
            vlm_instance = self._vlm_instances[idx]
            if window_floor is not None:
                window = self._context_windows[idx]
                if idx <= overflow_index or window is None or window <= window_floor:
                    continue
                tried_larger_credential = True

            try:
                method = getattr(vlm_instance, method_name)
                result = await method(*args, **kwargs)
                if not active_overflow:
                    self._switcher.commit_success(idx)
                return result
            except Exception as exc:
                _annotate_vlm_error(exc, vlm_instance)
                kind = model_error_kind(exc)

                if kind is ModelErrorKind.INPUT_TOO_LARGE:
                    window = self._context_windows[idx]
                    if window is None:
                        raise
                    overflow_error = overflow_error or exc
                    window_floor = window
                    overflow_index = idx
                    if idx == start:
                        active_overflow = True
                elif self._switcher.is_fail_fast(kind):
                    # Request-level failure: re-raise the original exception;
                    # trying other credentials is useless.
                    raise
                aggregated_errors.append((credential_id, kind, exc, idx))

                self._logger.info(
                    "vlm credential attempt failed credential_index=%d attempt=%d/%d error_code=%s",
                    idx,
                    offset + 1,
                    n,
                    kind.value,
                    extra={"error_code": kind.value},
                )

        if overflow_error is not None and not tried_larger_credential:
            raise overflow_error
        raise AllCredentialsFailedError(aggregated_errors)

    async def stream_with_failover(
        self,
        stream_factory: Callable[[VLMBase], AsyncIterator[Any]],
    ) -> AsyncIterator[Any]:
        """Stream with ordered credential failover before output starts.

        A credential may be replaced while opening or awaiting the first
        visible stream item.  After an item is emitted, switching would replay
        already delivered output, so subsequent errors fail the request.
        """
        aggregated_errors = []
        window_floor = None
        overflow_index = -1
        overflow_error = None
        tried_larger_credential = False
        active_overflow = False
        start = self._switcher.maybe_failback()
        n = self._switcher.n

        for offset in range(n):
            idx = (start + offset) % n
            credential_id = self._credential_ids[idx]
            vlm_instance = self._vlm_instances[idx]
            emitted = False
            if window_floor is not None:
                window = self._context_windows[idx]
                if idx <= overflow_index or window is None or window <= window_floor:
                    continue
                tried_larger_credential = True

            try:
                async for item in stream_factory(vlm_instance):
                    emitted = True
                    yield item
                if not active_overflow:
                    self._switcher.commit_success(idx)
                return
            except Exception as exc:
                _annotate_vlm_error(exc, vlm_instance)
                if emitted:
                    raise

                kind = model_error_kind(exc)
                if kind is ModelErrorKind.INPUT_TOO_LARGE:
                    window = self._context_windows[idx]
                    if window is None:
                        raise
                    overflow_error = overflow_error or exc
                    window_floor = window
                    overflow_index = idx
                    if idx == start:
                        active_overflow = True
                elif self._switcher.is_fail_fast(kind):
                    raise
                aggregated_errors.append((credential_id, kind, exc, idx))
                self._logger.info(
                    "vlm credential attempt failed credential_index=%d attempt=%d/%d error_code=%s",
                    idx,
                    offset + 1,
                    n,
                    kind.value,
                    extra={"error_code": kind.value},
                )

        if overflow_error is not None and not tried_larger_credential:
            raise overflow_error
        raise AllCredentialsFailedError(aggregated_errors)

    def get_completion(
        self,
        prompt: str = "",
        thinking: bool = False,
        tools: Optional[List[Dict[str, Any]]] = None,
        tool_choice: Optional[str] = None,
        messages: Optional[List[Dict[str, Any]]] = None,
    ) -> Union[str, VLMResponse]:
        """Get text completion with multi-credential failover support."""
        return self._get_completion_with_failover(
            "get_completion",
            prompt=prompt,
            thinking=thinking,
            tools=tools,
            tool_choice=tool_choice,
            messages=messages,
        )

    async def get_completion_async(
        self,
        prompt: str = "",
        thinking: bool = False,
        tools: Optional[List[Dict[str, Any]]] = None,
        tool_choice: Optional[str] = None,
        messages: Optional[List[Dict[str, Any]]] = None,
        max_tokens: Optional[int] = None,
        reasoning_effort: Optional[str] = None,
    ) -> Union[str, VLMResponse]:
        """Get text completion asynchronously with multi-credential failover support."""
        return await self._get_completion_with_failover_async(
            "get_completion_async",
            prompt=prompt,
            thinking=thinking,
            tools=tools,
            tool_choice=tool_choice,
            messages=messages,
            max_tokens=max_tokens,
            reasoning_effort=reasoning_effort,
        )

    def get_vision_completion(
        self,
        prompt: str = "",
        images: Optional[List[Union[str, Path, bytes]]] = None,
        thinking: bool = False,
        tools: Optional[List[Dict[str, Any]]] = None,
        tool_choice: Optional[str] = None,
        messages: Optional[List[Dict[str, Any]]] = None,
    ) -> Union[str, VLMResponse]:
        """Get vision completion with multi-credential failover support."""
        return self._get_completion_with_failover(
            "get_vision_completion",
            prompt=prompt,
            images=images,
            thinking=thinking,
            tools=tools,
            tool_choice=tool_choice,
            messages=messages,
        )

    async def get_vision_completion_async(
        self,
        prompt: str = "",
        images: Optional[List[Union[str, Path, bytes]]] = None,
        thinking: bool = False,
        tools: Optional[List[Dict[str, Any]]] = None,
        tool_choice: Optional[str] = None,
        messages: Optional[List[Dict[str, Any]]] = None,
    ) -> Union[str, VLMResponse]:
        """Get vision completion asynchronously with multi-credential failover support."""
        return await self._get_completion_with_failover_async(
            "get_vision_completion_async",
            prompt=prompt,
            images=images,
            thinking=thinking,
            tools=tools,
            tool_choice=tool_choice,
            messages=messages,
        )

    def supports_media(
        self,
        *,
        media_type: str,
        filename: str,
        size_bytes: int,
    ) -> bool:
        return any(
            vlm.supports_media(
                media_type=media_type,
                filename=filename,
                size_bytes=size_bytes,
            )
            for vlm in self._vlm_instances
        )

    async def get_media_completion_async(
        self,
        *,
        prompt: str,
        media_path: Path,
        filename: str,
        media_type: str,
    ) -> str:
        size_bytes = media_path.stat().st_size if media_path.exists() else 0
        start = self._switcher.maybe_failback()
        errors = []
        attempted = False
        active_credential_failed = False
        window_floor = None
        overflow_index = -1
        overflow_error = None
        tried_larger_credential = False
        active_overflow = False

        for offset in range(self._switcher.n):
            idx = (start + offset) % self._switcher.n
            vlm = self._vlm_instances[idx]
            if not vlm.supports_media(
                media_type=media_type,
                filename=filename,
                size_bytes=size_bytes,
            ):
                continue
            if window_floor is not None:
                window = self._context_windows[idx]
                if idx <= overflow_index or window is None or window <= window_floor:
                    continue
                tried_larger_credential = True

            attempted = True
            credential_id = self._credential_ids[idx]
            try:
                result = await vlm.get_media_completion_async(
                    prompt=prompt,
                    media_path=media_path,
                    filename=filename,
                    media_type=media_type,
                )
                # Capability routing alone must not change the credential used
                # by text and vision calls.
                if (idx == start or active_credential_failed) and not active_overflow:
                    self._switcher.commit_success(idx)
                return result
            except Exception as error:
                _annotate_vlm_error(error, vlm)
                kind = model_error_kind(error)
                if idx == start:
                    active_credential_failed = True
                if kind is ModelErrorKind.INPUT_TOO_LARGE:
                    window = self._context_windows[idx]
                    if window is None:
                        raise
                    overflow_error = overflow_error or error
                    window_floor = window
                    overflow_index = idx
                    if idx == start:
                        active_overflow = True
                elif self._switcher.is_fail_fast(kind):
                    raise
                errors.append((credential_id, kind, error, idx))
                self._logger.info(
                    "media credential attempt failed credential_index=%d error_code=%s",
                    idx,
                    kind.value,
                    extra={"error_code": kind.value},
                )

        if overflow_error is not None and not tried_larger_credential:
            raise overflow_error
        if attempted:
            raise AllCredentialsFailedError(errors)
        raise UnsupportedMediaInputError(
            f"No configured VLM supports {media_type} input {filename!r}"
        )

    @property
    def active_credential_id(self) -> str:
        """Get the ID of the currently active credential."""
        idx = self._switcher.get_active_index()
        if idx < len(self._credential_ids):
            return self._credential_ids[idx]
        return "exhausted"

    def get_token_usage(self) -> Dict[str, Any]:
        """Get combined token usage from all credential instances."""
        from openviking.models.vlm.token_usage import TokenUsageTracker

        if not self._vlm_instances:
            return {}

        trackers = [instance.token_tracker for instance in self._vlm_instances]
        if all(tracker is trackers[0] for tracker in trackers[1:]):
            return trackers[0].to_dict()

        merged_tracker = TokenUsageTracker.merge(*trackers)

        return merged_tracker.to_dict()

    def reset_token_usage(self) -> None:
        """Reset token usage for all credential instances."""
        for instance in self._vlm_instances:
            instance.reset_token_usage()

    def close(self) -> None:
        """Close all credential provider instances."""
        for instance in self._vlm_instances:
            instance.close()
