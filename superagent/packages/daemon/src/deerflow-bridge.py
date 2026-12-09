#!/usr/bin/env python3
# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Long-lived NDJSON JSON-RPC 2.0 stdio bridge for DeerFlowClient.

Adapts DeerFlow's embedded `DeerFlowClient` (and SQLite LangGraph checkpointer)
to OpenViking SuperAgent's shared runtime engine (`runtime/engine.mjs`):
  - Persistent sessions (`deerflow.session.open` / `deerflow.session.resume`)
  - Live model & reasoning-effort catalog (`deerflow.models.list` / `deerflow.session.update`)
  - Unattended policy injection (`systemPrompt` append + `ask_clarification` suppression)
  - Mid-turn steering (`before_model` injects queued steers and emits `steer.taken`)
  - In-place turn cancellation (`deerflow.turn.cancel` preserving checkpoint state)
  - Defense-in-depth OpenViking isolation (`memory.enabled = False`, reporting leaks)

Protocol transport: one JSON-RPC 2.0 object per newline on fd 1. Real stdout is
duplicated at startup and fd 1 is redirected to stderr so no library log or
stray print can corrupt the wire stream.
"""

from __future__ import annotations

import json
import os
import queue
import re
import sqlite3
import sys
import threading
import uuid
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

# Isolate the JSON-RPC wire fd BEFORE importing third-party libraries.
_RPC_FD = os.dup(1)
os.dup2(2, 1)
_RPC_OUT = os.fdopen(_RPC_FD, "w", encoding="utf-8", buffering=1)
sys.stdout = sys.stderr

PROTOCOL_VERSION = 1
ERR_PARSE = -32700
ERR_INVALID_REQUEST = -32600
ERR_METHOD_NOT_FOUND = -32601
ERR_INVALID_PARAMS = -32602
ERR_INTERNAL = -32603
ERR_TURN_REFUSED = -32000
ERR_NOT_CONFIGURED = -32001
ERR_SESSION_NOT_FOUND = -32002

ASK_CLARIFICATION_TOOL_NAME = "ask_clarification"


class _TurnCancelled(Exception):
    """Sentinel raised inside middleware or stream loop when a turn is cancelled."""


class _RpcError(Exception):
    """Structured JSON-RPC error returned to the daemon driver."""

    def __init__(self, code: int, message: str, data: dict[str, Any] | None = None):
        super().__init__(message)
        self.code = code
        self.message = message
        self.data = data


@dataclass
class _SteerItem:
    message_id: str
    prompt: str


@dataclass
class _TurnState:
    session_id: str
    message_id: str
    cancel_event: threading.Event = field(default_factory=threading.Event)
    steer_queue: "queue.Queue[_SteerItem]" = field(default_factory=queue.Queue)
    worker: threading.Thread | None = None
    finished: threading.Event = field(default_factory=threading.Event)


class _RpcWriter:
    """Thread-safe NDJSON writer onto the dedicated JSON-RPC stdout fd."""

    def __init__(self, stream):
        self._stream = stream
        self._lock = threading.Lock()

    def write(self, payload: dict[str, Any]) -> None:
        line = json.dumps(payload, ensure_ascii=False, separators=(",", ":"))
        with self._lock:
            self._stream.write(f"{line}\n")
            self._stream.flush()

    def respond(self, req_id: Any, result: Any) -> None:
        self.write({"jsonrpc": "2.0", "id": req_id, "result": result})

    def respond_error(self, req_id: Any, code: int, message: str, data: dict[str, Any] | None = None) -> None:
        err: dict[str, Any] = {"code": code, "message": message}
        if data:
            err["data"] = data
        self.write({"jsonrpc": "2.0", "id": req_id, "error": err})

    def emit_event(self, event_type: str, session_id: str, **data: Any) -> None:
        self.write(
            {
                "jsonrpc": "2.0",
                "method": "deerflow.event",
                "params": {"sessionId": session_id, "event": {"type": event_type, "data": data}},
            }
        )


def _extract_failure(exc: Exception) -> dict[str, Any] | None:
    """Extract structured HTTP status / provider error code for Core retry policy."""
    status = getattr(exc, "status_code", None)
    if not isinstance(status, int):
        resp = getattr(exc, "response", None)
        status = getattr(resp, "status_code", None)
    code = getattr(exc, "code", None)
    body = getattr(exc, "body", None)
    if isinstance(body, dict):
        err = body.get("error") if isinstance(body.get("error"), dict) else body
        if not isinstance(code, str) and isinstance(err.get("code"), str):
            code = err["code"]
        elif not isinstance(code, str) and isinstance(err.get("type"), str):
            code = err["type"]
    if not isinstance(status, int):
        match = re.search(r"\b(?:HTTP\s*|status(?:\s*code)?[:=\s]+)([45]\d\d)\b", str(exc), re.IGNORECASE)
        if match:
            status = int(match.group(1))
    failure: dict[str, Any] = {}
    if isinstance(status, int) and 100 <= status <= 599:
        failure["status"] = status
    if isinstance(code, str) and code.strip():
        normalized = re.sub(r"[^A-Za-z0-9]+", "_", code.strip()).strip("_").upper()
        if normalized:
            failure["code"] = normalized
    return failure or None


def _is_openviking_name(text: str) -> bool:
    return bool(re.search(r"openviking|\bov[-_]?mcp\b", str(text or ""), re.IGNORECASE))


def _append_system_prompt(existing: Any, addition: str, system_message_cls: Any) -> Any:
    if not addition:
        return existing
    if existing is None:
        return system_message_cls(content=addition)
    if isinstance(existing, str):
        return f"{existing}\n\n{addition}" if existing.strip() else addition
    content = getattr(existing, "content", None)
    if isinstance(content, str):
        combined = f"{content}\n\n{addition}" if content.strip() else addition
        return system_message_cls(content=combined)
    if isinstance(content, list):
        return system_message_cls(content=[*content, {"type": "text", "text": f"\n\n{addition}"}])
    return system_message_cls(content=f"{content}\n\n{addition}")


def _build_middleware(bridge: "DeerFlowBridge"):
    from langchain.agents.middleware import AgentMiddleware
    from langchain_core.messages import HumanMessage, SystemMessage

    class SuperAgentBridgeMiddleware(AgentMiddleware):
        """Injects SuperAgent conversation policy, suppresses interactive prompts,
        enforces in-place cancellation, and folds mid-turn steers into the loop."""

        def _drain_steers_or_cancel(self) -> dict[str, Any] | None:
            turn = bridge.current_turn
            if turn is None:
                return None
            if turn.cancel_event.is_set():
                raise _TurnCancelled("turn cancelled")
            injected: list[Any] = []
            while True:
                try:
                    item = turn.steer_queue.get_nowait()
                except queue.Empty:
                    break
                if turn.cancel_event.is_set():
                    bridge.rpc.emit_event(
                        "steer.dropped",
                        turn.session_id,
                        messageId=item.message_id,
                        reason="turn cancelled before steer was read",
                    )
                    raise _TurnCancelled("turn cancelled")
                injected.append(HumanMessage(content=item.prompt))
                bridge.rpc.emit_event("steer.taken", turn.session_id, messageId=item.message_id)
            if injected:
                return {"messages": injected}
            return None

        def before_model(self, state: Any, runtime: Any) -> dict[str, Any] | None:
            return self._drain_steers_or_cancel()

        async def abefore_model(self, state: Any, runtime: Any) -> dict[str, Any] | None:
            return self._drain_steers_or_cancel()

        def _prepare_request(self, request: Any) -> Any:
            turn = bridge.current_turn
            if turn is not None and turn.cancel_event.is_set():
                raise _TurnCancelled("turn cancelled")
            overrides: dict[str, Any] = {}
            policy = bridge.system_prompt
            if policy:
                overrides["system_message"] = _append_system_prompt(
                    getattr(request, "system_message", None), policy, SystemMessage
                )
            tools = getattr(request, "tools", None)
            if isinstance(tools, list):
                filtered = [
                    tool
                    for tool in tools
                    if (tool.get("name") if isinstance(tool, dict) else getattr(tool, "name", None))
                    != ASK_CLARIFICATION_TOOL_NAME
                ]
                if len(filtered) != len(tools):
                    overrides["tools"] = filtered
            if overrides and hasattr(request, "override"):
                return request.override(**overrides)
            return request

        def wrap_model_call(self, request: Any, handler: Any) -> Any:
            return handler(self._prepare_request(request))

        async def awrap_model_call(self, request: Any, handler: Any) -> Any:
            return await handler(self._prepare_request(request))

    return SuperAgentBridgeMiddleware()


class DeerFlowBridge:
    """Stateful JSON-RPC server owning one embedded DeerFlowClient instance."""

    def __init__(self, rpc: _RpcWriter):
        self.rpc = rpc
        self._lock = threading.RLock()
        self._client: Any = None
        self._checkpointer: Any = None
        self._sqlite_conn: sqlite3.Connection | None = None
        self._deerflow_version: str = "unknown"
        self.session_id: str | None = None
        self.system_prompt: str = ""
        self.model: str = ""
        self.effort: str = ""
        self.current_turn: _TurnState | None = None
        self._subagents_enabled = os.environ.get("OV_SUPERAGENT_DEERFLOW_SUBAGENTS", "0").strip().lower() in {
            "1",
            "true",
            "yes",
            "on",
        }

    # ---- client bootstrap --------------------------------------------------

    def _ensure_client(self) -> Any:
        if self._client is not None:
            return self._client

        import importlib.metadata
        from langgraph.checkpoint.sqlite import SqliteSaver
        from deerflow.client import DeerFlowClient

        try:
            self._deerflow_version = importlib.metadata.version("deerflow-harness")
        except Exception:
            self._deerflow_version = "dev"

        config_path = os.environ.get("DEER_FLOW_CONFIG_PATH", "").strip() or None
        if config_path and not Path(config_path).is_file():
            raise _RpcError(ERR_NOT_CONFIGURED, f"DeerFlow config.yaml not found at {config_path}")

        db_path_raw = os.environ.get("OV_SUPERAGENT_DEERFLOW_CHECKPOINT_DB", "").strip()
        if not db_path_raw:
            base_home = Path(os.environ.get("DEER_FLOW_HOME", ".deer-flow"))
            db_path = base_home / "superagent-checkpoints.db"
        else:
            db_path = Path(db_path_raw)
        db_path.parent.mkdir(parents=True, exist_ok=True)
        self._sqlite_conn = sqlite3.connect(str(db_path), check_same_thread=False)
        self._checkpointer = SqliteSaver(self._sqlite_conn)
        self._checkpointer.setup()

        middleware = _build_middleware(self)
        try:
            client = DeerFlowClient(
                config_path=config_path,
                checkpointer=self._checkpointer,
                subagent_enabled=self._subagents_enabled,
                plan_mode=False,
                middlewares=[middleware],
            )
        except FileNotFoundError as exc:
            raise _RpcError(ERR_NOT_CONFIGURED, f"DeerFlow config.yaml not found: {exc}") from exc
        except Exception as exc:
            raise _RpcError(ERR_NOT_CONFIGURED, f"Failed to initialize DeerFlowClient: {exc}") from exc

        # Defense-in-depth OpenViking isolation: never run DeerFlow's own memory
        # pipeline alongside OpenViking SuperAgent.
        app_cfg = getattr(client, "_app_config", None)
        memory_cfg = getattr(app_cfg, "memory", None)
        if memory_cfg is not None:
            try:
                memory_cfg.enabled = False
                if hasattr(memory_cfg, "injection_enabled"):
                    memory_cfg.injection_enabled = False
            except Exception:
                pass
        hitl_cfg = getattr(app_cfg, "hitl_approval", None)
        if hitl_cfg is not None:
            try:
                hitl_cfg.enabled = False
            except Exception:
                pass

        self._client = client
        return client

    def _detect_openviking_leaks(self) -> list[str]:
        """Report any OpenViking plugin/MCP that survived config isolation."""
        leaks: list[str] = []
        client = self._client
        if client is None:
            return leaks
        try:
            mcp_cfg = client.get_mcp_config()
            servers = mcp_cfg.get("mcp_servers") or mcp_cfg.get("mcpServers") or {}
            if isinstance(servers, dict):
                for name, entry in servers.items():
                    if name == "personal_agent":
                        continue
                    enabled = True if not isinstance(entry, dict) else entry.get("enabled", True)
                    if enabled and (_is_openviking_name(name) or _is_openviking_name(json.dumps(entry))):
                        leaks.append(f"mcp:{name}")
        except Exception:
            pass
        return leaks

    def _raw_models(self) -> tuple[list[dict[str, Any]], str]:
        client = self._ensure_client()
        listing = client.list_models() or {}
        models = listing.get("models") if isinstance(listing, dict) else []
        if not isinstance(models, list):
            models = []
        default_model = ""
        if models and isinstance(models[0], dict):
            default_model = str(models[0].get("name") or "")
        return models, default_model

    def _validate_model_and_effort(self, model: str, effort: str) -> tuple[str, str]:
        models, default_model = self._raw_models()
        if not models:
            raise _RpcError(ERR_NOT_CONFIGURED, "No models configured in DeerFlow config.yaml")
        target_model = model or self.model or default_model
        entry = next((m for m in models if isinstance(m, dict) and m.get("name") == target_model), None)
        if model and entry is None:
            raise _RpcError(ERR_INVALID_PARAMS, f"Unknown model: {model}", {"code": "MODEL_UNAVAILABLE"})
        if entry is None:
            entry = models[0]
            target_model = str(entry.get("name") or "")
        target_effort = effort
        if target_effort:
            effort_cfg = (entry.get("reasoning") or {}).get("effort") if isinstance(entry.get("reasoning"), dict) else None
            if isinstance(effort_cfg, dict) and isinstance(effort_cfg.get("values"), list):
                allowed = [str(v) for v in effort_cfg["values"]]
                if target_effort not in allowed:
                    raise _RpcError(
                        ERR_INVALID_PARAMS,
                        f"Model {target_model} does not support reasoning effort '{target_effort}'",
                        {"code": "UNSUPPORTED_REASONING_EFFORT"},
                    )
            elif entry.get("supports_reasoning_effort") is False or (
                isinstance(entry.get("reasoning"), dict) and effort_cfg is None
            ):
                raise _RpcError(
                    ERR_INVALID_PARAMS,
                    f"Model {target_model} does not support reasoning effort",
                    {"code": "UNSUPPORTED_REASONING_EFFORT"},
                )
        return target_model, target_effort

    # ---- JSON-RPC handlers -------------------------------------------------

    def handle(self, method: str, params: dict[str, Any]) -> Any:
        if method == "deerflow.initialize":
            return self._handle_initialize(params)
        if method == "deerflow.session.open":
            return self._handle_session_open(params)
        if method == "deerflow.session.resume":
            return self._handle_session_resume(params)
        if method == "deerflow.models.list":
            return self._handle_models_list()
        if method == "deerflow.session.update":
            return self._handle_session_update(params)
        if method == "deerflow.turn.send":
            return self._handle_turn_send(params)
        if method == "deerflow.turn.cancel":
            return self._handle_turn_cancel(params)
        raise _RpcError(ERR_METHOD_NOT_FOUND, f"Unknown method: {method}")

    def _handle_initialize(self, params: dict[str, Any]) -> dict[str, Any]:
        models, default_model = self._raw_models()
        leaks = self._detect_openviking_leaks()
        return {
            "protocolVersion": PROTOCOL_VERSION,
            "deerflowVersion": self._deerflow_version,
            "configured": len(models) > 0,
            "models": models,
            "defaultModel": default_model,
            "openVikingLeaks": leaks,
        }

    def _handle_session_open(self, params: dict[str, Any]) -> dict[str, Any]:
        models, default_model = self._raw_models()
        if not models:
            raise _RpcError(ERR_NOT_CONFIGURED, "No models configured in DeerFlow config.yaml")
        requested_model = str(params.get("model") or "").strip()
        requested_effort = str(params.get("effort") or "").strip()
        resolved_model, resolved_effort = self._validate_model_and_effort(requested_model, requested_effort)
        session_id = str(params.get("sessionId") or "").strip() or f"df-{uuid.uuid4().hex[:16]}"
        with self._lock:
            self.session_id = session_id
            self.system_prompt = str(params.get("systemPrompt") or "")
            self.model = resolved_model or default_model
            self.effort = resolved_effort
        return {
            "sessionId": session_id,
            "model": self.model,
            "effort": self.effort,
            "models": models,
            "defaultModel": default_model,
            "openVikingLeaks": self._detect_openviking_leaks(),
        }

    def _handle_session_resume(self, params: dict[str, Any]) -> dict[str, Any]:
        session_id = str(params.get("sessionId") or "").strip()
        if not session_id:
            raise _RpcError(ERR_INVALID_PARAMS, "sessionId is required")
        models, default_model = self._raw_models()
        if not models:
            raise _RpcError(ERR_NOT_CONFIGURED, "No models configured in DeerFlow config.yaml")

        tuple_record = self._checkpointer.get_tuple(
            {"configurable": {"thread_id": session_id, "checkpoint_ns": ""}}
        )
        if tuple_record is None:
            raise _RpcError(ERR_SESSION_NOT_FOUND, f"Session transcript not found: {session_id}")

        checkpoint = getattr(tuple_record, "checkpoint", None) or {}
        channel_values = checkpoint.get("channel_values") if isinstance(checkpoint, dict) else {}
        messages = channel_values.get("messages") if isinstance(channel_values, dict) else []
        has_turns = False
        if isinstance(messages, list):
            for msg in messages:
                mtype = getattr(msg, "type", None) or (msg.get("type") if isinstance(msg, dict) else None)
                if mtype in ("human", "ai", "user", "assistant"):
                    has_turns = True
                    break

        requested_model = str(params.get("model") or "").strip()
        requested_effort = str(params.get("effort") or "").strip()
        resolved_model, resolved_effort = self._validate_model_and_effort(requested_model, requested_effort)
        with self._lock:
            self.session_id = session_id
            self.system_prompt = str(params.get("systemPrompt") or "")
            self.model = resolved_model or default_model
            self.effort = resolved_effort

        return {
            "sessionId": session_id,
            "model": self.model,
            "effort": self.effort,
            "models": models,
            "defaultModel": default_model,
            "empty": not has_turns,
            "openVikingLeaks": self._detect_openviking_leaks(),
        }

    def _handle_models_list(self) -> dict[str, Any]:
        models, default_model = self._raw_models()
        return {"models": models, "defaultModel": default_model}

    def _handle_session_update(self, params: dict[str, Any]) -> dict[str, Any]:
        requested_model = str(params.get("model") or "").strip()
        requested_effort = str(params.get("effort") or "").strip()
        resolved_model, resolved_effort = self._validate_model_and_effort(requested_model, requested_effort)
        models, default_model = self._raw_models()
        with self._lock:
            if requested_model:
                self.model = resolved_model
            if "effort" in params:
                self.effort = resolved_effort
            current_model = self.model or default_model
            current_effort = self.effort
        return {
            "model": current_model,
            "effort": current_effort,
            "models": models,
            "defaultModel": default_model,
        }

    def _handle_turn_send(self, params: dict[str, Any]) -> dict[str, Any]:
        session_id = str(params.get("sessionId") or self.session_id or "").strip()
        prompt = str(params.get("prompt") or "")
        mode = str(params.get("mode") or "start")
        message_id = str(params.get("messageId") or f"msg-{uuid.uuid4().hex[:10]}")

        if not session_id or session_id != self.session_id:
            raise _RpcError(ERR_SESSION_NOT_FOUND, f"No active session matching {session_id!r}")
        if not prompt:
            raise _RpcError(ERR_INVALID_PARAMS, "prompt must be non-empty")

        with self._lock:
            if mode == "steer":
                turn = self.current_turn
                if turn is None or turn.cancel_event.is_set() or turn.finished.is_set():
                    raise _RpcError(ERR_TURN_REFUSED, "No active turn to steer")
                turn.steer_queue.put(_SteerItem(message_id=message_id, prompt=prompt))
                return {"accepted": True, "messageId": message_id, "disposition": "queued"}

            if self.current_turn is not None and not self.current_turn.finished.is_set():
                raise _RpcError(ERR_TURN_REFUSED, "A turn is already in progress")

            turn = _TurnState(session_id=session_id, message_id=message_id)
            model_name = self.model
            effort = self.effort
            self.current_turn = turn
            worker = threading.Thread(
                target=self._run_turn,
                args=(turn, prompt, model_name, effort),
                name=f"deerflow-turn-{message_id}",
                daemon=True,
            )
            turn.worker = worker
            worker.start()

        return {"accepted": True, "messageId": message_id, "disposition": "started"}

    def _handle_turn_cancel(self, params: dict[str, Any]) -> dict[str, Any]:
        with self._lock:
            turn = self.current_turn
        if turn is None:
            return {"cancelled": True}
        turn.cancel_event.set()
        if turn.worker is not None and turn.worker.is_alive():
            turn.worker.join(timeout=12.0)
        return {"cancelled": True}

    # ---- turn execution worker ---------------------------------------------

    def _run_turn(self, turn: _TurnState, prompt: str, model_name: str, effort: str) -> None:
        session_id = turn.session_id
        error_msg: str | None = None
        failure_info: dict[str, Any] | None = None
        cancelled = False
        stream_gen = None

        try:
            client = self._ensure_client()
            self.rpc.emit_event("turn.acknowledged", session_id, messageId=turn.message_id)
            self.rpc.emit_event("model.working", session_id, working=True)

            stream_kwargs: dict[str, Any] = {
                "thread_id": session_id,
                "emit_values": False,
                "plan_mode": False,
                "subagent_enabled": self._subagents_enabled,
            }
            if model_name:
                stream_kwargs["model_name"] = model_name
            if effort:
                stream_kwargs["reasoning_effort"] = effort
                stream_kwargs["thinking_enabled"] = effort not in ("off", "none")

            stream_gen = client.stream(prompt, **stream_kwargs)
            for event in stream_gen:
                if turn.cancel_event.is_set():
                    cancelled = True
                    break
                self._forward_stream_event(session_id, event)
        except _TurnCancelled:
            cancelled = True
        except Exception as exc:
            if turn.cancel_event.is_set():
                cancelled = True
            else:
                error_msg = str(exc) or exc.__class__.__name__
                failure_info = _extract_failure(exc)
        finally:
            if stream_gen is not None:
                try:
                    stream_gen.close()
                except Exception:
                    pass

            # Settle every steer never consumed by `before_model` BEFORE
            # reporting `turn.ended` so the engine can deterministically
            # requeue them as the next turn.
            while True:
                try:
                    leftover = turn.steer_queue.get_nowait()
                except queue.Empty:
                    break
                self.rpc.emit_event(
                    "steer.dropped",
                    session_id,
                    messageId=leftover.message_id,
                    reason="turn cancelled" if cancelled else "turn ended before steer was read",
                )

            with self._lock:
                if self.current_turn is turn:
                    self.current_turn = None
                turn.finished.set()

            end_payload: dict[str, Any] = {"ok": error_msg is None and not cancelled}
            if cancelled:
                end_payload["cancelled"] = True
            if error_msg is not None:
                end_payload["error"] = error_msg
            if failure_info is not None:
                end_payload["failure"] = failure_info
            self.rpc.emit_event("turn.ended", session_id, **end_payload)

    def _forward_stream_event(self, session_id: str, event: Any) -> None:
        etype = getattr(event, "type", None)
        data = getattr(event, "data", None)
        if not isinstance(data, dict):
            return

        if etype == "messages-tuple":
            msg_type = data.get("type")
            if msg_type == "ai":
                extra = data.get("additional_kwargs")
                if isinstance(extra, dict):
                    reasoning = extra.get("reasoning_content")
                    if isinstance(reasoning, str) and reasoning:
                        self.rpc.emit_event("assistant.thinking", session_id, text=reasoning)
                content = data.get("content")
                if isinstance(content, str) and content:
                    self.rpc.emit_event(
                        "assistant.delta",
                        session_id,
                        messageId=str(data.get("id") or ""),
                        delta=content,
                    )
                for tc in data.get("tool_calls") or []:
                    if not isinstance(tc, dict):
                        continue
                    self.rpc.emit_event("model.working", session_id, working=False)
                    self.rpc.emit_event(
                        "tool.started",
                        session_id,
                        toolCallId=str(tc.get("id") or ""),
                        name=str(tc.get("name") or "unknown tool"),
                        input=tc.get("args") if isinstance(tc.get("args"), dict) else tc.get("args"),
                    )
            elif msg_type == "tool":
                failed = bool(data.get("is_error")) or data.get("status") == "error"
                self.rpc.emit_event(
                    "tool.ended",
                    session_id,
                    toolCallId=str(data.get("tool_call_id") or data.get("id") or ""),
                    name=str(data.get("name") or ""),
                    failed=failed,
                    output=data.get("content"),
                )
                self.rpc.emit_event("model.working", session_id, working=True)
        elif etype == "end":
            usage = data.get("usage")
            if isinstance(usage, dict):
                self.rpc.emit_event(
                    "turn.usage",
                    session_id,
                    inputTokens=int(usage.get("input_tokens") or 0),
                    cachedInputTokens=int(usage.get("cached_input_tokens") or 0),
                    outputTokens=int(usage.get("output_tokens") or 0),
                    reasoningTokens=int(usage.get("reasoning_tokens") or 0),
                )

    def close(self) -> None:
        with self._lock:
            turn = self.current_turn
        if turn is not None:
            turn.cancel_event.set()
            if turn.worker is not None and turn.worker.is_alive():
                turn.worker.join(timeout=3.0)
        if self._sqlite_conn is not None:
            try:
                self._sqlite_conn.close()
            except Exception:
                pass
            self._sqlite_conn = None


def main() -> int:
    rpc = _RpcWriter(_RPC_OUT)
    bridge = DeerFlowBridge(rpc)
    try:
        for raw_line in sys.stdin:
            line = raw_line.strip()
            if not line:
                continue
            try:
                frame = json.loads(line)
            except json.JSONDecodeError as exc:
                rpc.respond_error(None, ERR_PARSE, f"Invalid JSON: {exc}")
                continue
            if not isinstance(frame, dict):
                rpc.respond_error(None, ERR_INVALID_REQUEST, "JSON-RPC frame must be an object")
                continue
            req_id = frame.get("id")
            method = frame.get("method")
            params = frame.get("params")
            if not isinstance(method, str):
                if req_id is not None:
                    rpc.respond_error(req_id, ERR_INVALID_REQUEST, "Missing method")
                continue
            if params is None:
                params = {}
            elif not isinstance(params, dict):
                if req_id is not None:
                    rpc.respond_error(req_id, ERR_INVALID_PARAMS, "params must be an object")
                continue
            try:
                result = bridge.handle(method, params)
                if req_id is not None:
                    rpc.respond(req_id, result)
            except _RpcError as exc:
                if req_id is not None:
                    rpc.respond_error(req_id, exc.code, exc.message, exc.data)
            except Exception as exc:
                if req_id is not None:
                    rpc.respond_error(req_id, ERR_INTERNAL, str(exc) or exc.__class__.__name__)
    finally:
        bridge.close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
