# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0

from __future__ import annotations

import asyncio
import json
import time
from types import SimpleNamespace
from typing import Any, Callable, Dict, List, Optional

from openviking.models.model_error import ModelError, ModelErrorKind


def _convert_content_for_responses(content: Any) -> Any:
    if isinstance(content, str):
        return content
    if not isinstance(content, list):
        return str(content) if content else ""
    converted: List[Dict[str, Any]] = []
    for part in content:
        if not isinstance(part, dict):
            continue
        part_type = part.get("type")
        if part_type == "text":
            converted.append({"type": "input_text", "text": part.get("text", "")})
            continue
        if part_type == "image_url":
            image_value = part.get("image_url", {})
            url = image_value.get("url", "") if isinstance(image_value, dict) else str(image_value)
            entry: Dict[str, Any] = {"type": "input_image", "image_url": url}
            if isinstance(image_value, dict) and image_value.get("detail"):
                entry["detail"] = image_value["detail"]
            converted.append(entry)
            continue
        if part_type in {"input_text", "input_image"}:
            converted.append(part)
            continue
        text_value = part.get("text")
        if text_value:
            converted.append({"type": "input_text", "text": text_value})
    return converted or ""


def _convert_tools_for_responses(tools: Any) -> Optional[List[Dict[str, Any]]]:
    if not isinstance(tools, list):
        return None
    converted: List[Dict[str, Any]] = []
    for tool in tools:
        if not isinstance(tool, dict):
            continue
        function = tool.get("function")
        if not isinstance(function, dict):
            continue
        name = str(function.get("name", "") or "").strip()
        if not name:
            continue
        converted.append(
            {
                "type": "function",
                "name": name,
                "description": function.get("description", ""),
                "parameters": function.get("parameters", {}),
            }
        )
    return converted or None


def _stringify_response_payload(value: Any, *, default: str = "") -> str:
    if value is None:
        return default
    if isinstance(value, str):
        return value
    if isinstance(value, list):
        text_parts: List[str] = []
        for part in value:
            if not isinstance(part, dict):
                continue
            part_type = part.get("type")
            if part_type in {"text", "input_text", "output_text"}:
                text = part.get("text")
                if text is not None:
                    text_parts.append(str(text))
        if text_parts:
            return "".join(text_parts)
    try:
        return json.dumps(value, ensure_ascii=False)
    except TypeError:
        return str(value)


def _convert_tool_output_for_responses(content: Any) -> Any:
    if isinstance(content, list):
        converted = _convert_content_for_responses(content)
        if isinstance(converted, list) and any(
            part.get("type") == "input_image" for part in converted if isinstance(part, dict)
        ):
            return converted
    return _stringify_response_payload(content)


def _convert_tool_call_history(tool_calls: Any) -> List[Dict[str, Any]]:
    if not isinstance(tool_calls, list):
        return []
    converted: List[Dict[str, Any]] = []
    for tool_call in tool_calls:
        if not isinstance(tool_call, dict):
            continue
        function = tool_call.get("function")
        if not isinstance(function, dict):
            continue
        name = str(function.get("name", "") or "").strip()
        if not name:
            continue
        converted.append(
            {
                "type": "function_call",
                "call_id": str(tool_call.get("id", "") or tool_call.get("call_id", "") or ""),
                "name": name,
                "arguments": _stringify_response_payload(function.get("arguments"), default="{}"),
            }
        )
    return converted


def _convert_message_for_responses(message: Dict[str, Any]) -> List[Dict[str, Any]]:
    role = str(message.get("role", "user") or "user")
    content = message.get("content")
    if role == "tool":
        return [
            {
                "type": "function_call_output",
                "call_id": str(message.get("tool_call_id", "") or message.get("call_id", "") or ""),
                "output": _convert_tool_output_for_responses(content),
            }
        ]
    if role == "assistant":
        converted: List[Dict[str, Any]] = []
        converted_content = _convert_content_for_responses(content)
        if converted_content not in ("", []):
            converted.append({"role": "assistant", "content": converted_content})
        converted.extend(_convert_tool_call_history(message.get("tool_calls")))
        return converted
    normalized_role = role if role in {"user", "assistant"} else "user"
    return [{"role": normalized_role, "content": _convert_content_for_responses(content)}]


def _item_get(obj: Any, key: str, default: Any = None) -> Any:
    value = getattr(obj, key, None)
    if value is None and isinstance(obj, dict):
        value = obj.get(key, default)
    return default if value is None else value


def _chat_usage(response: Any) -> SimpleNamespace | None:
    usage = _item_get(response, "usage")
    prompt = _item_get(usage, "input_tokens")
    completion = _item_get(usage, "output_tokens")
    total = _item_get(usage, "total_tokens")
    if prompt is None and completion is None and total is None:
        return None
    return SimpleNamespace(prompt_tokens=prompt, completion_tokens=completion, total_tokens=total)


class CodexStreamError(ModelError):
    """A stream failure can still carry measured token usage."""

    def __init__(
        self,
        message: str,
        *,
        kind: ModelErrorKind = ModelErrorKind.UNKNOWN,
        code: str | None = None,
        usage: SimpleNamespace | None = None,
    ):
        super().__init__(kind, message, provider="openai-codex", code=code)
        self.usage = usage


def _build_chat_completion_like_response(
    final_response: Any, model: str, *, truncated: bool = False
) -> Any:
    text_parts: List[str] = []
    tool_calls: List[Any] = []
    for item in getattr(final_response, "output", []) or []:
        item_type = _item_get(item, "type")
        if item_type == "message":
            for part in _item_get(item, "content", []) or []:
                if _item_get(part, "type") in {"output_text", "text"}:
                    text_parts.append(str(_item_get(part, "text", "")))
            continue
        if item_type == "function_call" and not truncated:
            tool_calls.append(
                SimpleNamespace(
                    id=_item_get(item, "call_id", ""),
                    type="function",
                    function=SimpleNamespace(
                        name=_item_get(item, "name", ""),
                        arguments=_item_get(item, "arguments", "{}"),
                    ),
                )
            )
    message = SimpleNamespace(
        role="assistant",
        content="".join(text_parts).strip() or None,
        tool_calls=tool_calls or None,
    )
    choice = SimpleNamespace(
        index=0,
        message=message,
        finish_reason="tool_calls" if tool_calls else ("length" if truncated else "stop"),
    )
    return SimpleNamespace(
        choices=[choice],
        model=model,
        usage=_chat_usage(final_response),
    )


def _build_final_response_from_stream_events(
    completed_response: Any,
    collected_output_items: List[Any],
    collected_text_deltas: List[str],
    has_function_calls: bool,
) -> Any:
    output = getattr(completed_response, "output", None) if completed_response is not None else None
    if output:
        return completed_response

    fallback_output: List[Any] = []
    if collected_output_items:
        fallback_output = list(collected_output_items)
    elif collected_text_deltas and not has_function_calls:
        fallback_output = [
            SimpleNamespace(
                type="message",
                role="assistant",
                status="completed",
                content=[SimpleNamespace(type="output_text", text="".join(collected_text_deltas))],
            )
        ]

    return SimpleNamespace(
        output=fallback_output,
        usage=getattr(completed_response, "usage", None)
        if completed_response is not None
        else None,
    )


class CodexCompletionsAdapter:
    def __init__(
        self,
        client_factory: Callable[[], Any],
        model: str,
        auth_retry_client_factory: Optional[Callable[[], Any]] = None,
        on_stream_error: Callable[[CodexStreamError, float], None] | None = None,
    ):
        self._client_factory = client_factory
        self._model = model
        self._auth_retry_client_factory = auth_retry_client_factory
        self._on_stream_error = on_stream_error

    def _create_response(self, **kwargs) -> Any:
        client = self._client_factory()
        messages = kwargs.get("messages") or []
        model = kwargs.get("model") or self._model
        instructions_parts: List[str] = []
        input_messages: List[Dict[str, Any]] = []
        for message in messages:
            if not isinstance(message, dict):
                continue
            role = str(message.get("role", "user") or "user")
            content = message.get("content") or ""
            if role in {"system", "developer"}:
                instructions_parts.append(content if isinstance(content, str) else str(content))
                continue
            input_messages.extend(_convert_message_for_responses(message))
        response_kwargs: Dict[str, Any] = {
            "model": model,
            "instructions": "\n\n".join(part for part in instructions_parts if part).strip()
            or "You are a helpful assistant.",
            "input": input_messages or [{"role": "user", "content": ""}],
            "store": False,
        }
        tools = _convert_tools_for_responses(kwargs.get("tools"))
        if tools:
            response_kwargs["tools"] = tools
        reasoning_effort = kwargs.get("reasoning_effort")
        if reasoning_effort:
            response_kwargs["reasoning"] = {"effort": reasoning_effort}
        collected_output_items: List[Any] = []
        collected_text_deltas: List[str] = []
        has_function_calls = False
        truncated = False
        started = time.perf_counter()
        try:
            stream = client.responses.create(**response_kwargs, stream=True)
        except Exception as exc:
            status_code = getattr(exc, "status_code", None)
            if status_code is None:
                status_code = getattr(getattr(exc, "response", None), "status_code", None)
            if status_code != 401 or self._auth_retry_client_factory is None:
                raise
            client = self._auth_retry_client_factory()
            stream = client.responses.create(**response_kwargs, stream=True)
        try:
            for event in stream:
                event_type = getattr(event, "type", "")
                if event_type == "response.output_item.done":
                    item = getattr(event, "item", None)
                    if item is not None:
                        collected_output_items.append(item)
                    continue
                if "output_text.delta" in event_type:
                    delta = getattr(event, "delta", "")
                    if delta:
                        collected_text_deltas.append(delta)
                    continue
                if "function_call" in event_type:
                    has_function_calls = True
                    continue
                terminal_response = getattr(event, "response", None)
                if event_type == "response.completed":
                    break
                if event_type not in {"response.failed", "response.incomplete", "error"}:
                    continue

                details = _item_get(terminal_response, "incomplete_details")
                reason = _item_get(details, "reason")
                if event_type == "response.incomplete" and reason == "max_output_tokens":
                    truncated = True
                    break

                error = _item_get(terminal_response, "error", event)
                kind = ModelErrorKind.UNKNOWN
                if reason == "content_filter":
                    kind = ModelErrorKind.CONTENT_SAFETY
                raise CodexStreamError(
                    f"Codex stream ended with {event_type}",
                    kind=kind,
                    code=reason or _item_get(error, "code"),
                    usage=_chat_usage(terminal_response) or _chat_usage(event),
                )
            else:
                raise CodexStreamError(
                    "Codex stream ended before response.completed",
                    kind=ModelErrorKind.TRANSIENT_NETWORK_ERROR,
                )
        except CodexStreamError as exc:
            if self._on_stream_error is not None:
                self._on_stream_error(exc, time.perf_counter() - started)
            raise
        finally:
            close = getattr(stream, "close", None)
            if callable(close):
                close()
        final_response = _build_final_response_from_stream_events(
            terminal_response,
            collected_output_items,
            collected_text_deltas,
            has_function_calls,
        )
        return _build_chat_completion_like_response(final_response, model, truncated=truncated)

    def create(self, **kwargs) -> Any:
        if kwargs.get("stream"):
            raise NotImplementedError("Streaming is not supported for openai-codex.")
        response = self._create_response(**kwargs)
        return response


class CodexChatShim:
    def __init__(self, adapter: CodexCompletionsAdapter):
        self.completions = adapter


class CodexAsyncCompletionsAdapter:
    def __init__(self, sync_adapter: CodexCompletionsAdapter):
        self._sync_adapter = sync_adapter

    async def create(self, **kwargs) -> Any:
        if kwargs.get("stream"):
            raise NotImplementedError("Streaming is not supported for openai-codex.")
        from openviking.service.task.tracker_concurrency import run_to_completion

        response = await run_to_completion(
            lambda: asyncio.to_thread(self._sync_adapter._create_response, **kwargs)
        )
        return response


class CodexAsyncChatShim:
    def __init__(self, adapter: CodexAsyncCompletionsAdapter):
        self.completions = adapter
