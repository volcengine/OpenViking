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

import hashlib
import json
import os
import queue
import re
import shutil
import signal
import sqlite3
import subprocess
import sys
import threading
import time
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
DEFAULT_RECURSION_LIMIT = 1000
SUPERAGENT_WORKSPACE_MOUNT = "/mnt/superagent-workspace"
SUPERAGENT_MEDIA_MOUNT = "/mnt/superagent-media"
LOCAL_FILE_TOOLS = frozenset({"read_file", "ls", "glob", "grep", "write_file", "str_replace"})

# Turns on the bubblewrap sandbox for the workspace bash tool. Off by default:
# lark-cli and other CLIs need the owner's home, which the sandbox hides.
BASH_SANDBOX_ENV = "DF_BASH_SANDBOX"
BASH_SANDBOX_UNAVAILABLE_EXIT = 126
BASH_SYSTEM_DIRS = ("/usr", "/bin", "/sbin", "/lib", "/lib32", "/lib64", "/libx32")
# What name resolution, TLS and the dynamic loader need, not all of /etc.
BASH_ETC_PATHS = (
    "/etc/alternatives",
    "/etc/ca-certificates",
    "/etc/group",
    "/etc/hosts",
    "/etc/ld.so.cache",
    "/etc/ld.so.conf",
    "/etc/ld.so.conf.d",
    "/etc/localtime",
    "/etc/nsswitch.conf",
    "/etc/passwd",
    "/etc/pki",
    "/etc/resolv.conf",
    "/etc/ssl",
)
BASH_PATH = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"
BASH_ENV_PASSTHROUGH = ("LANG", "LC_ALL", "LC_CTYPE", "TERM", "TZ")


class _TurnCancelled(Exception):
    """Sentinel raised inside middleware or stream loop when a turn is cancelled."""


class _ModelFallbackError(Exception):
    """Raised when DeerFlow's LLMErrorHandlingMiddleware converts a provider error
    into a synthetic fallback AIMessage so SuperAgent Core observes the failure."""

    def __init__(self, message: str, failure: dict[str, Any] | None = None):
        super().__init__(message)
        self.message = message
        self.failure = failure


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
    summary_digest: bytes | None = None
    last_model_exc: BaseException | None = None
    tool_outcomes: dict[str, dict[str, Any]] = field(default_factory=dict)


_LAST_BASH_EXIT_CODE = threading.local()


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
    if not isinstance(code, str) and (
        exc.__class__.__name__ == "GraphRecursionError"
        or "GRAPH_RECURSION_LIMIT" in str(exc)
        or "recursion limit" in str(exc).lower()
    ):
        code = "RECURSION_LIMIT"
    failure: dict[str, Any] = {}
    if isinstance(status, int) and 100 <= status <= 599:
        failure["status"] = status
    if isinstance(code, str) and code.strip():
        normalized = re.sub(r"[^A-Za-z0-9]+", "_", code.strip()).strip("_").upper()
        if normalized:
            failure["code"] = normalized
    return failure or None


def _extract_failure_from_fallback(
    extra: dict[str, Any],
    last_exc: BaseException | None = None,
) -> tuple[str, dict[str, Any] | None]:
    """Build (error_message, structured_failure) from a DeerFlow error-fallback AIMessage."""
    failure = _extract_failure(last_exc) if last_exc is not None else None
    failure = dict(failure) if failure else {}

    detail = str(extra.get("error_detail") or "").strip()
    reason = str(extra.get("reason") or "").strip().lower()
    error_type = str(extra.get("error_type") or "").strip()

    if "status" not in failure and detail:
        match = re.search(
            r"\b(?:HTTP\s*|status(?:\s*code)?[:=\s]+|Error\s*code[:=\s]+)([45]\d\d)\b",
            detail,
            re.IGNORECASE,
        )
        if match:
            failure["status"] = int(match.group(1))
    if "status" not in failure:
        if error_type == "RateLimitError" or reason in ("busy", "burst_rate"):
            failure["status"] = 429
        elif error_type == "AuthenticationError" or reason == "auth":
            failure["status"] = 401
        elif error_type == "PermissionDeniedError":
            failure["status"] = 403
        elif error_type == "BadRequestError":
            failure["status"] = 400
    if "code" not in failure and error_type:
        normalized = re.sub(r"[^A-Za-z0-9]+", "_", error_type).strip("_").upper()
        if normalized:
            failure["code"] = normalized

    message = detail or (str(last_exc) if last_exc is not None else "") or error_type or "LLM request failed"
    return message, (failure or None)


def _resolve_recursion_limit(client: Any, env: dict[str, str] | None = None) -> int:
    """Resolve LangGraph recursion_limit, honoring env override and max_recursion_limit cap."""
    source_env = env if env is not None else os.environ
    raw = str(source_env.get("OV_SUPERAGENT_DEERFLOW_RECURSION_LIMIT") or "").strip()
    limit = DEFAULT_RECURSION_LIMIT
    if raw:
        try:
            parsed = int(raw)
            if parsed > 0:
                limit = parsed
        except ValueError:
            pass
    app_cfg = getattr(client, "_app_config", None)
    cap = getattr(app_cfg, "max_recursion_limit", None)
    if isinstance(cap, int) and cap > 0:
        return min(limit, cap)
    return limit


def _host_to_mount_path(candidate: str, host_root: str, mount_prefix: str) -> str | None:
    """Translate an absolute host path under host_root (raw or realpath) to mount_prefix."""
    if not candidate or not host_root or not os.path.isabs(candidate):
        return None
    norm_candidate = os.path.normpath(candidate)
    for root in {os.path.normpath(host_root), os.path.realpath(host_root)}:
        if norm_candidate == root:
            return mount_prefix
        prefix = root.rstrip(os.sep) + os.sep
        if norm_candidate.startswith(prefix):
            rel = norm_candidate[len(prefix) :].replace(os.sep, "/")
            return f"{mount_prefix}/{rel}"
    real_candidate = os.path.realpath(candidate)
    real_root = os.path.realpath(host_root)
    if real_candidate == real_root:
        return mount_prefix
    real_prefix = real_root.rstrip(os.sep) + os.sep
    if real_candidate.startswith(real_prefix):
        rel = real_candidate[len(real_prefix) :].replace(os.sep, "/")
        return f"{mount_prefix}/{rel}"
    return None


def _stage_media_file(host_path: str, media_dir: str) -> str | None:
    """Translate a media file host path to /mnt/superagent-media, staging if outside media_dir."""
    if not host_path or not media_dir or not os.path.isabs(host_path):
        return None
    direct = _host_to_mount_path(host_path, media_dir, SUPERAGENT_MEDIA_MOUNT)
    if direct is not None:
        return direct
    if not os.path.isfile(host_path):
        return None
    staged_dir = Path(media_dir) / "_staged"
    staged_dir.mkdir(parents=True, exist_ok=True)
    digest = hashlib.sha256(os.path.realpath(host_path).encode("utf-8")).hexdigest()[:12]
    safe_name = re.sub(r"[^A-Za-z0-9._-]+", "_", os.path.basename(host_path)) or "attachment"
    staged_file = staged_dir / f"{digest}-{safe_name}"
    try:
        shutil.copy2(host_path, staged_file)
    except OSError:
        return None
    return f"{SUPERAGENT_MEDIA_MOUNT}/_staged/{staged_file.name}"


def _rewrite_media_payload_text(text: str, media_dir: str) -> str:
    """Rewrite host file paths inside get_message_media text/JSON payloads."""
    if not text or not media_dir:
        return text

    def _rewrite_obj(obj: Any) -> tuple[Any, bool]:
        changed = False
        if isinstance(obj, dict):
            out = {}
            for key, value in obj.items():
                if key == "path" and isinstance(value, str) and os.path.isabs(value):
                    mapped = _stage_media_file(value, media_dir)
                    if mapped and mapped != value:
                        out[key] = mapped
                        changed = True
                        continue
                new_val, sub_changed = _rewrite_obj(value)
                out[key] = new_val
                changed = changed or sub_changed
            return out, changed
        if isinstance(obj, list):
            out_list = []
            for item in obj:
                new_item, sub_changed = _rewrite_obj(item)
                out_list.append(new_item)
                changed = changed or sub_changed
            return out_list, changed
        return obj, False

    try:
        parsed = json.loads(text)
    except Exception:
        parsed = None
    if parsed is not None:
        rewritten, changed = _rewrite_obj(parsed)
        if changed:
            return json.dumps(rewritten, ensure_ascii=False)

    # Rewrite SuperAgent's plain-text `get_message_media` lines:
    # `- file name.txt (123 bytes, text/plain): /abs/host/path`
    line_pattern = re.compile(r"^(\s*-\s+[^:\r\n]+:\s+)(/[^\r\n]+?)\s*$")
    rewritten_lines: list[str] = []
    any_line_changed = False
    for line in text.splitlines():
        match = line_pattern.match(line)
        if match:
            prefix, host_path = match.group(1), match.group(2)
            mapped = _stage_media_file(host_path, media_dir)
            if mapped and mapped != host_path:
                rewritten_lines.append(f"{prefix}{mapped}")
                any_line_changed = True
                continue
        rewritten_lines.append(line)
    updated = "\n".join(rewritten_lines) if any_line_changed else text

    # Fallback: replace raw media_dir prefix occurrences in plain text output.
    for root in sorted({os.path.normpath(media_dir), os.path.realpath(media_dir)}, key=len, reverse=True):
        if root and root in updated:
            updated = updated.replace(root, SUPERAGENT_MEDIA_MOUNT)
    return updated


def _image_extensions(path: str) -> tuple[str, ...]:
    """The extensions view_image accepts for a file's contents, the usual one first."""
    with open(path, "rb") as handle:
        head = handle.read(12)
    if head.startswith(b"\xff\xd8\xff"):
        return (".jpg", ".jpeg")
    if head.startswith(b"\x89PNG\r\n\x1a\n"):
        return (".png",)
    if head.startswith(b"RIFF") and head[8:12] == b"WEBP":
        return (".webp",)
    if head.startswith((b"GIF87a", b"GIF89a")):
        return (".gif",)
    return ()


def _sandbox_sees_thread_workspace() -> bool:
    """Whether a file written to the thread workspace on this host is visible to
    DeerFlow's sandbox: yes for the local provider and local containers, no for
    remote sandboxes."""
    try:
        from deerflow.sandbox.sandbox_provider import get_sandbox_provider

        return bool(getattr(get_sandbox_provider(), "uses_thread_data_mounts", False))
    except Exception:
        return False


def _stage_image_for_view(image_path: str, media_dir: str, thread_data: Any) -> str | None:
    """Copy a SuperAgent attachment into the thread workspace for DeerFlow's view_image.

    view_image only accepts /mnt/user-data paths, whatever sandbox.mounts says,
    and an extension that matches the contents. Connectors may save attachments
    without one (Slack names them by hash), so the copy gets the right one.
    Returns the path to pass instead, or None to leave the call unchanged.
    """
    if not image_path or not media_dir or not isinstance(thread_data, dict):
        return None
    workspace_path = thread_data.get("workspace_path")
    if not workspace_path:
        return None
    media_root = os.path.realpath(media_dir)
    prefix = SUPERAGENT_MEDIA_MOUNT + "/"
    source = os.path.join(media_root, image_path[len(prefix) :].lstrip("/")) if image_path.startswith(prefix) else image_path
    source = os.path.realpath(source)
    # Only files that really live in the media directory: no "..", no symlink out.
    if not source.startswith(media_root + os.sep) or not os.path.isfile(source):
        return None
    rel_dir = ".superagent-media"
    name = os.path.relpath(source, media_root).replace(os.sep, "_")
    try:
        extensions = _image_extensions(source)
        if extensions and os.path.splitext(name)[1].lower() not in extensions:
            name += extensions[0]
        target_dir = Path(workspace_path) / rel_dir
        target_dir.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(source, target_dir / name)
    except OSError:
        return None
    return f"/mnt/user-data/workspace/{rel_dir}/{name}"


def _translate_virtual_mounts_in_command(command: str, workspace: str, media_dir: str) -> str:
    """Translate SuperAgent virtual mount prefixes inside workspace_bash commands
    to their host paths so bash and LocalSandbox file tools share the same view."""
    if not command:
        return command
    translated = command
    pairs: list[tuple[str, str]] = []
    if media_dir:
        pairs.append((SUPERAGENT_MEDIA_MOUNT, os.path.realpath(media_dir)))
    if workspace and os.path.isdir(workspace):
        pairs.append((SUPERAGENT_WORKSPACE_MOUNT, os.path.realpath(workspace)))
    for mount_prefix, host_root in pairs:
        if mount_prefix not in translated:
            continue
        pattern = re.compile(
            r"(?<![A-Za-z0-9_./-])" + re.escape(mount_prefix) + r"(?=$|[\s/\"'`;|&><):])"
        )
        translated = pattern.sub(lambda _m, dst=host_root: dst, translated)
    return translated


class _BashSandboxUnavailable(Exception):
    """The sandbox for the workspace bash tool cannot be started on this host."""


def _bash_sandbox_prefix(bwrap: str, workspace: str, media_dir: str) -> list[str]:
    """bwrap arguments: the workspace read-write, attachments and system directories
    read-only, nothing else of the host. The network is shared."""
    args = [bwrap, "--unshare-all", "--share-net", "--die-with-parent", "--new-session"]
    for directory in BASH_SYSTEM_DIRS:
        if os.path.islink(directory):
            args += ["--symlink", os.readlink(directory), directory]
        elif os.path.isdir(directory):
            args += ["--ro-bind", directory, directory]
    for entry in BASH_ETC_PATHS:
        if os.path.exists(entry):
            args += ["--ro-bind", os.path.realpath(entry), entry]
    args += ["--proc", "/proc", "--dev", "/dev", "--tmpfs", "/tmp"]
    # After /tmp: a workspace may live there. Attachments come last, so they
    # stay read-only even when the media directory is inside the workspace.
    real_workspace = os.path.realpath(workspace)
    for target in dict.fromkeys((real_workspace, os.path.abspath(workspace), SUPERAGENT_WORKSPACE_MOUNT)):
        args += ["--bind", real_workspace, target]
    if media_dir and os.path.isdir(media_dir):
        real_media = os.path.realpath(media_dir)
        for target in dict.fromkeys((real_media, os.path.abspath(media_dir), SUPERAGENT_MEDIA_MOUNT)):
            args += ["--ro-bind", real_media, target]
    return args + ["--chdir", real_workspace]


def _bash_sandbox_env(workspace: str) -> dict[str, str]:
    """The bridge's own environment holds model API keys: pass none of it but the locale."""
    env = {name: os.environ[name] for name in BASH_ENV_PASSTHROUGH if os.environ.get(name)}
    env.update(PATH=BASH_PATH, HOME=os.path.realpath(workspace), TMPDIR="/tmp")
    return env


def _bash_sandbox_enabled() -> bool:
    return os.environ.get(BASH_SANDBOX_ENV, "").strip().lower() in {"1", "true", "yes", "on"}


def _bash_launch(command: str, workspace: str, media_dir: str) -> tuple[list[str], dict[str, str] | None]:
    """(argv, env) that runs a workspace bash command, in the sandbox when it is on.

    A sandbox that was asked for and cannot start is an error, never a reason to
    run the command without it."""
    shell = ["/bin/sh", "-c", command]
    if not _bash_sandbox_enabled():
        return shell, None
    hint = f"The operator of this instance turned the sandbox on with {BASH_SANDBOX_ENV}."
    bwrap = shutil.which("bwrap")
    if not bwrap:
        raise _BashSandboxUnavailable(f"bubblewrap (bwrap) is not installed on this host, so bash is disabled. {hint}")
    prefix = _bash_sandbox_prefix(bwrap, workspace, media_dir)
    env = _bash_sandbox_env(workspace)
    # bwrap exits 1 when the host forbids user namespaces, like a command that
    # failed. Starting it once tells the two apart.
    key = tuple(prefix)
    if key not in _WORKING_BASH_SANDBOXES:
        try:
            probe = subprocess.run(
                [*prefix, "/bin/sh", "-c", "exit 0"],
                env=env, stdin=subprocess.DEVNULL, capture_output=True, text=True, errors="replace", timeout=10,
            )
            problem = "" if probe.returncode == 0 else (probe.stderr.strip() or f"exit code {probe.returncode}")
        except (OSError, subprocess.SubprocessError) as exc:
            problem = str(exc)
        if problem:
            raise _BashSandboxUnavailable(f"the bubblewrap sandbox cannot start on this host ({problem[:300]}), so bash is disabled. {hint}")
        _WORKING_BASH_SANDBOXES.add(key)
    return [*prefix, *shell], env


_WORKING_BASH_SANDBOXES: set[tuple[str, ...]] = set()


def _extract_tool_outcome(
    tool_name: str,
    result: Any,
    captured_exit_code: int | None = None,
) -> tuple[bool, int | None]:
    """Determine (failed, exit_code) from a tool return value or ToolMessage."""
    exit_code: int | None = captured_exit_code if isinstance(captured_exit_code, int) else None
    status = getattr(result, "status", None)
    failed = status == "error"

    extra = getattr(result, "additional_kwargs", None)
    if isinstance(extra, dict):
        meta = extra.get("deerflow_tool_meta")
        if isinstance(meta, dict):
            if meta.get("status") == "error":
                failed = True
            meta_exit = meta.get("exit_code")
            if exit_code is None and isinstance(meta_exit, int) and not isinstance(meta_exit, bool):
                exit_code = meta_exit

    content = getattr(result, "content", result)
    if exit_code is None and tool_name == "bash" and isinstance(content, str):
        match = re.match(r"^Exit code (-?\d+)\b", content.strip())
        if match:
            exit_code = int(match.group(1))
        elif content.startswith("Error: command timed out"):
            failed = True
            exit_code = 124

    if isinstance(exit_code, int) and exit_code != 0:
        failed = True
    return failed, exit_code


def _annotate_tool_error_result(result: Any, exit_code: int | None) -> Any:
    """Mark a failed ToolMessage with status='error' and deerflow_tool_meta."""
    if not hasattr(result, "model_copy") or not hasattr(result, "status"):
        return result
    existing_extra = getattr(result, "additional_kwargs", None)
    extra = dict(existing_extra) if isinstance(existing_extra, dict) else {}
    existing_meta = extra.get("deerflow_tool_meta")
    meta = dict(existing_meta) if isinstance(existing_meta, dict) else {}
    meta["status"] = "error"
    if isinstance(exit_code, int):
        meta["exit_code"] = exit_code
    extra["deerflow_tool_meta"] = meta
    try:
        return result.model_copy(update={"status": "error", "additional_kwargs": extra})
    except Exception:
        return result


def _rewrite_media_tool_result(result: Any, media_dir: str) -> Any:
    """Rewrite host paths in a get_message_media ToolMessage result to mounted paths."""
    if not media_dir or result is None:
        return result
    content = getattr(result, "content", None)
    if isinstance(content, str):
        updated = _rewrite_media_payload_text(content, media_dir)
        if updated != content:
            try:
                return result.model_copy(update={"content": updated})
            except Exception:
                result.content = updated
        return result
    if isinstance(content, list):
        changed = False
        new_blocks = []
        for block in content:
            if isinstance(block, dict) and block.get("type") == "text" and isinstance(block.get("text"), str):
                updated_text = _rewrite_media_payload_text(block["text"], media_dir)
                if updated_text != block["text"]:
                    new_blocks.append({**block, "text": updated_text})
                    changed = True
                    continue
            new_blocks.append(block)
        if changed:
            try:
                return result.model_copy(update={"content": new_blocks})
            except Exception:
                result.content = new_blocks
    return result


def _is_openviking_name(text: str) -> bool:
    return bool(re.search(r"openviking|\bov[-_]?mcp\b", str(text or ""), re.IGNORECASE))


def _entry_is_openviking(value: Any) -> bool:
    if isinstance(value, str):
        trimmed = value.strip()
        if not trimmed:
            return False
        if re.match(r"^https?://", trimmed, re.IGNORECASE):
            return _is_openviking_name(trimmed)
        if os.path.isabs(trimmed) or "/" in trimmed or "\\" in trimmed:
            p = Path(trimmed)
            return _is_openviking_name(f"{p.parent.name}/{p.name}")
        return _is_openviking_name(trimmed)
    if isinstance(value, list):
        return any(_entry_is_openviking(item) for item in value)
    if isinstance(value, dict):
        return any(_is_openviking_name(k) or _entry_is_openviking(v) for k, v in value.items())
    return False


def _extract_skill_system(existing: Any) -> str:
    """Keep DeerFlow's <skill_system> block only when at least one skill is listed."""
    text = ""
    if isinstance(existing, str):
        text = existing
    elif existing is not None:
        content = getattr(existing, "content", None)
        if isinstance(content, str):
            text = content
    if not text or "<skill>" not in text:
        return ""
    match = re.search(r"<skill_system>[\s\S]*?</skill_system>", text)
    return match.group(0).strip() if match else ""


def _build_system_message(existing: Any, policy: str, system_message_cls: Any) -> Any:
    """Use SuperAgent's conversation policy + SOUL as the primary system prompt
    instead of appending it after DeerFlow's 21k-char Web-UI template."""
    if not policy:
        return existing
    skills = _extract_skill_system(existing)
    combined = f"{policy}\n\n{skills}" if skills else policy
    return system_message_cls(content=combined)


def _runtime_thread_id(runtime: Any) -> str:
    context = getattr(runtime, "context", None)
    if isinstance(context, dict):
        tid = context.get("thread_id")
        if isinstance(tid, str) and tid:
            return tid
    return ""


def _build_workspace_bash_tool(bridge: "DeerFlowBridge"):
    from langchain_core.tools import tool

    max_output_chars = 20_000
    default_timeout_s = 120.0

    @tool("bash", parse_docstring=True)
    def workspace_bash(command: str, description: str = "") -> str:
        """Execute a shell command directly in the SuperAgent workspace directory.

        Args:
            command: The shell command to run inside the workspace.
            description: Optional short description of what the command does.
        """
        cwd = bridge.workspace if bridge.workspace and os.path.isdir(bridge.workspace) else os.getcwd()
        turn = bridge.current_turn
        if turn is not None and turn.cancel_event.is_set():
            raise _TurnCancelled("turn cancelled")

        timeout_s = default_timeout_s
        try:
            app_cfg = getattr(bridge._client, "_app_config", None)
            sandbox_cfg = getattr(app_cfg, "sandbox", None)
            cfg_timeout = getattr(sandbox_cfg, "bash_command_timeout", None)
            if isinstance(cfg_timeout, (int, float)) and cfg_timeout > 0:
                timeout_s = float(cfg_timeout)
        except Exception:
            pass

        resolved_command = _translate_virtual_mounts_in_command(command, cwd, bridge.media_dir)
        try:
            argv, env = _bash_launch(resolved_command, cwd, bridge.media_dir)
        except _BashSandboxUnavailable as exc:
            _LAST_BASH_EXIT_CODE.exit_code = BASH_SANDBOX_UNAVAILABLE_EXIT
            return f"Error: {exc}"
        proc = subprocess.Popen(
            argv,
            env=env,
            cwd=cwd,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            text=True,
            errors="replace",
            close_fds=True,
            start_new_session=True,
        )
        chunks: list[str] = []

        def _drain() -> None:
            assert proc.stdout is not None
            try:
                for chunk in iter(lambda: proc.stdout.read(4096), ""):
                    chunks.append(chunk)
            except Exception:
                pass

        reader = threading.Thread(target=_drain, daemon=True)
        reader.start()

        deadline = time.monotonic() + timeout_s
        timed_out = False
        cancelled = False
        try:
            while proc.poll() is None:
                if turn is not None and turn.cancel_event.is_set():
                    cancelled = True
                    break
                if time.monotonic() >= deadline:
                    timed_out = True
                    break
                time.sleep(0.05)
        finally:
            if proc.poll() is None:
                try:
                    os.killpg(proc.pid, signal.SIGTERM)
                except Exception:
                    try:
                        proc.terminate()
                    except Exception:
                        pass
                try:
                    proc.wait(timeout=2.0)
                except Exception:
                    try:
                        os.killpg(proc.pid, signal.SIGKILL)
                    except Exception:
                        try:
                            proc.kill()
                        except Exception:
                            pass
            reader.join(timeout=2.0)

        if cancelled:
            raise _TurnCancelled("turn cancelled")

        output = "".join(chunks)
        if len(output) > max_output_chars:
            output = output[:max_output_chars] + "\n... [output truncated]"
        if timed_out:
            _LAST_BASH_EXIT_CODE.exit_code = 124
            return f"Error: command timed out after {int(timeout_s)}s\n{output}".strip()
        exit_code = proc.returncode if isinstance(proc.returncode, int) else 0
        _LAST_BASH_EXIT_CODE.exit_code = exit_code
        if exit_code != 0:
            suffix = f"\n{output}" if output else ""
            return f"Exit code {exit_code}{suffix}".strip()
        return output if output else "(no output)"

    if _bash_sandbox_enabled():
        workspace_bash.description += (
            "\n\nCommands run in a sandbox that sees the workspace (read-write), attachments under "
            f"{SUPERAGENT_MEDIA_MOUNT} (read-only) and the system directories. Other host files and "
            "credentials are not there, and background processes end with the command."
        )
    return workspace_bash


def _build_middleware(bridge: "DeerFlowBridge", *, include_workspace_bash: bool = False):
    from langchain.agents.middleware import AgentMiddleware
    from langchain_core.messages import HumanMessage, SystemMessage

    extra_tools = [_build_workspace_bash_tool(bridge)] if include_workspace_bash else []

    class SuperAgentBridgeMiddleware(AgentMiddleware):
        """Injects SuperAgent conversation policy, suppresses interactive prompts,
        enforces in-place cancellation, exposes workspace shell when LocalSandbox
        disables host bash, and folds mid-turn steers into the loop."""

        tools = extra_tools

        def _turn_for(self, runtime: Any) -> _TurnState | None:
            tid = _runtime_thread_id(runtime)
            if tid:
                turn = bridge.turn_for_session(tid)
                if turn is not None:
                    return turn
            return bridge.current_turn

        def _drain_steers_or_cancel(self, runtime: Any) -> dict[str, Any] | None:
            turn = self._turn_for(runtime)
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
            return self._drain_steers_or_cancel(runtime)

        async def abefore_model(self, state: Any, runtime: Any) -> dict[str, Any] | None:
            return self._drain_steers_or_cancel(runtime)

        def _prepare_request(self, request: Any) -> Any:
            runtime = getattr(request, "runtime", None)
            turn = self._turn_for(runtime)
            if turn is not None and turn.cancel_event.is_set():
                raise _TurnCancelled("turn cancelled")
            overrides: dict[str, Any] = {}
            tid = _runtime_thread_id(runtime) or (turn.session_id if turn is not None else "")
            policy = bridge.prompt_for_session(tid)
            if policy:
                overrides["system_message"] = _build_system_message(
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
            prepared = self._prepare_request(request)
            turn = self._turn_for(getattr(request, "runtime", None))
            try:
                return handler(prepared)
            except Exception as exc:
                if turn is not None:
                    turn.last_model_exc = exc
                raise

        async def awrap_model_call(self, request: Any, handler: Any) -> Any:
            prepared = self._prepare_request(request)
            turn = self._turn_for(getattr(request, "runtime", None))
            try:
                return await handler(prepared)
            except Exception as exc:
                if turn is not None:
                    turn.last_model_exc = exc
                raise

        def _prepare_tool_request(self, request: Any) -> tuple[Any, str, str]:
            tool_call = getattr(request, "tool_call", None)
            if not isinstance(tool_call, dict):
                return request, "", ""
            name = str(tool_call.get("name") or "")
            call_id = str(tool_call.get("id") or "")
            args = tool_call.get("args")
            if name == "view_image" and isinstance(args, dict):
                state = getattr(request, "state", None) or getattr(getattr(request, "runtime", None), "state", None) or {}
                if hasattr(request, "override") and _sandbox_sees_thread_workspace():
                    staged = _stage_image_for_view(str(args.get("image_path") or ""), bridge.media_dir, state.get("thread_data"))
                    if staged is not None:
                        request = request.override(tool_call={**tool_call, "args": {**args, "image_path": staged}})
            if include_workspace_bash and name in LOCAL_FILE_TOOLS and isinstance(args, dict):
                raw_path = args.get("path")
                if isinstance(raw_path, str) and os.path.isabs(raw_path):
                    mapped = _host_to_mount_path(raw_path, bridge.workspace, SUPERAGENT_WORKSPACE_MOUNT)
                    if mapped is None and bridge.media_dir:
                        mapped = _host_to_mount_path(raw_path, bridge.media_dir, SUPERAGENT_MEDIA_MOUNT)
                    if mapped is not None and mapped != raw_path:
                        new_call = {**tool_call, "args": {**args, "path": mapped}}
                        if hasattr(request, "override"):
                            request = request.override(tool_call=new_call)
            return request, name, call_id

        def _finalize_tool_result(self, request: Any, name: str, call_id: str, result: Any) -> Any:
            captured_exit = getattr(_LAST_BASH_EXIT_CODE, "exit_code", None)
            _LAST_BASH_EXIT_CODE.exit_code = None
            failed, exit_code = _extract_tool_outcome(name, result, captured_exit)
            turn = self._turn_for(getattr(request, "runtime", None))
            if turn is not None and call_id:
                outcome: dict[str, Any] = {"failed": failed}
                if isinstance(exit_code, int):
                    outcome["exit_code"] = exit_code
                turn.tool_outcomes[call_id] = outcome
            if failed:
                result = _annotate_tool_error_result(result, exit_code)
            if bridge.media_dir and name.endswith("get_message_media"):
                result = _rewrite_media_tool_result(result, bridge.media_dir)
            return result

        def wrap_tool_call(self, request: Any, handler: Any) -> Any:
            prepared, name, call_id = self._prepare_tool_request(request)
            _LAST_BASH_EXIT_CODE.exit_code = None
            try:
                result = handler(prepared)
            except Exception:
                _LAST_BASH_EXIT_CODE.exit_code = None
                turn = self._turn_for(getattr(request, "runtime", None))
                if turn is not None and call_id:
                    turn.tool_outcomes[call_id] = {"failed": True}
                raise
            return self._finalize_tool_result(request, name, call_id, result)

        async def awrap_tool_call(self, request: Any, handler: Any) -> Any:
            prepared, name, call_id = self._prepare_tool_request(request)
            _LAST_BASH_EXIT_CODE.exit_code = None
            try:
                result = await handler(prepared)
            except Exception:
                _LAST_BASH_EXIT_CODE.exit_code = None
                turn = self._turn_for(getattr(request, "runtime", None))
                if turn is not None and call_id:
                    turn.tool_outcomes[call_id] = {"failed": True}
                raise
            return self._finalize_tool_result(request, name, call_id, result)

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
        self.workspace: str = os.getcwd()
        self.media_dir: str = os.environ.get("OV_SUPERAGENT_DEERFLOW_MEDIA_DIR", "").strip()
        self.system_prompt: str = ""
        self._system_prompts: dict[str, str] = {}
        self.model: str = ""
        self.effort: str = ""
        self.current_turn: _TurnState | None = None
        self._turns_by_session: dict[str, _TurnState] = {}
        self._subagents_enabled = os.environ.get("OV_SUPERAGENT_DEERFLOW_SUBAGENTS", "0").strip().lower() in {
            "1",
            "true",
            "yes",
            "on",
        }

    def turn_for_session(self, session_id: str) -> _TurnState | None:
        with self._lock:
            return self._turns_by_session.get(session_id)

    def prompt_for_session(self, session_id: str) -> str:
        with self._lock:
            if session_id and session_id in self._system_prompts:
                return self._system_prompts[session_id]
            return self.system_prompt

    def _set_workspace(self, workspace: Any) -> None:
        value = str(workspace or "").strip()
        if value and os.path.isdir(value):
            self.workspace = os.path.abspath(value)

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

        include_workspace_bash = False
        try:
            from deerflow.config.app_config import get_app_config, reload_app_config
            from deerflow.sandbox.security import uses_local_sandbox_provider

            if config_path is not None:
                reload_app_config(config_path)
            include_workspace_bash = bool(uses_local_sandbox_provider(get_app_config()))
        except Exception:
            include_workspace_bash = False

        middleware = _build_middleware(self, include_workspace_bash=include_workspace_bash)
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

        # Mount SuperAgent workspace and media directory into LocalSandboxProvider
        # so file tools (read_file/ls/glob/grep) can open Core media attachments
        # and workspace files instead of failing with Permission denied.
        if include_workspace_bash:
            self._ensure_superagent_sandbox_mounts(app_cfg)

        self._client = client
        return client

    def _ensure_superagent_sandbox_mounts(self, app_cfg: Any) -> None:
        sandbox_cfg = getattr(app_cfg, "sandbox", None)
        if sandbox_cfg is None:
            return
        try:
            from deerflow.config.sandbox_config import VolumeMountConfig

            mounts = list(getattr(sandbox_cfg, "mounts", None) or [])
            existing_targets = {str(getattr(m, "container_path", "")).rstrip("/") for m in mounts}

            if self.workspace and os.path.isdir(self.workspace) and SUPERAGENT_WORKSPACE_MOUNT not in existing_targets:
                mounts.append(
                    VolumeMountConfig(
                        host_path=os.path.realpath(self.workspace),
                        container_path=SUPERAGENT_WORKSPACE_MOUNT,
                        read_only=False,
                    )
                )
            if self.media_dir:
                media_path = Path(self.media_dir)
                if not media_path.exists():
                    media_path.mkdir(parents=True, mode=0o700, exist_ok=True)
                if SUPERAGENT_MEDIA_MOUNT not in existing_targets:
                    mounts.append(
                        VolumeMountConfig(
                            host_path=os.path.realpath(self.media_dir),
                            container_path=SUPERAGENT_MEDIA_MOUNT,
                            read_only=True,
                        )
                    )
            sandbox_cfg.mounts = mounts
            try:
                from deerflow.sandbox import tools as sandbox_tools

                custom_mounts_fn = getattr(sandbox_tools, "_get_custom_mounts", None)
                if custom_mounts_fn is not None and hasattr(custom_mounts_fn, "_cached"):
                    custom_mounts_fn._cached = None
            except Exception:
                pass
        except Exception:
            pass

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
                    if enabled and (_is_openviking_name(name) or _entry_is_openviking(entry)):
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
        self._set_workspace(params.get("workspace"))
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
        self._set_workspace(params.get("workspace"))
        models, default_model = self._raw_models()
        if not models:
            raise _RpcError(ERR_NOT_CONFIGURED, "No models configured in DeerFlow config.yaml")
        requested_model = str(params.get("model") or "").strip()
        requested_effort = str(params.get("effort") or "").strip()
        resolved_model, resolved_effort = self._validate_model_and_effort(requested_model, requested_effort)
        session_id = str(params.get("sessionId") or "").strip() or f"df-{uuid.uuid4().hex[:16]}"
        prompt_text = str(params.get("systemPrompt") or "")
        with self._lock:
            self.session_id = session_id
            self.system_prompt = prompt_text
            self._system_prompts[session_id] = prompt_text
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
        prompt_text = str(params.get("systemPrompt") or "")
        with self._lock:
            self.session_id = session_id
            self.system_prompt = prompt_text
            self._system_prompts[session_id] = prompt_text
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

            if (
                self.current_turn is not None
                and not self.current_turn.cancel_event.is_set()
                and not self.current_turn.finished.is_set()
            ):
                raise _RpcError(ERR_TURN_REFUSED, "A turn is already in progress")

            turn = _TurnState(session_id=session_id, message_id=message_id)
            model_name = self.model
            effort = self.effort
            self.current_turn = turn
            self._turns_by_session[session_id] = turn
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
        target_session = str(params.get("sessionId") or "").strip()
        with self._lock:
            turn = self._turns_by_session.get(target_session) if target_session else self.current_turn
            if turn is None:
                turn = self.current_turn
        if turn is None:
            return {"cancelled": True}
        turn.cancel_event.set()
        # Wait briefly for an in-flight turn to unwind without blocking JSON-RPC
        # commands (such as /new) if a turn is parked inside a held external tool call.
        if turn.worker is not None and turn.worker.is_alive():
            turn.worker.join(timeout=1.0)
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
                "recursion_limit": _resolve_recursion_limit(client),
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
                self._forward_stream_event(turn, event)
        except _TurnCancelled:
            cancelled = True
        except _ModelFallbackError as exc:
            if turn.cancel_event.is_set():
                cancelled = True
            else:
                error_msg = exc.message
                failure_info = exc.failure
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

    def _forward_stream_event(self, turn: _TurnState, event: Any) -> None:
        session_id = turn.session_id
        etype = getattr(event, "type", None)
        data = getattr(event, "data", None)
        if not isinstance(data, dict):
            return

        if etype == "values" and "summary_text" in data:
            # The first snapshot can contain a summary restored from a checkpoint.
            # Only a change within this turn is evidence of a new summarization.
            summary = data["summary_text"]
            if summary is None or isinstance(summary, str):
                digest = hashlib.sha256((summary or "").encode("utf-8", errors="replace")).digest()
                if summary and turn.summary_digest is not None and digest != turn.summary_digest:
                    self.rpc.emit_event("context.compacted", session_id)
                turn.summary_digest = digest
        elif etype == "messages-tuple":
            msg_type = data.get("type")
            if msg_type == "ai":
                extra = data.get("additional_kwargs")
                if isinstance(extra, dict):
                    if extra.get("deerflow_error_fallback") is True:
                        msg, failure = _extract_failure_from_fallback(extra, turn.last_model_exc)
                        raise _ModelFallbackError(msg, failure)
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
                tool_call_id = str(data.get("tool_call_id") or data.get("id") or "")
                outcome = turn.tool_outcomes.pop(tool_call_id, None) if tool_call_id else None
                exit_code = outcome.get("exit_code") if isinstance(outcome, dict) else None
                failed = (
                    bool(data.get("is_error"))
                    or data.get("status") == "error"
                    or bool(outcome and outcome.get("failed"))
                    or (isinstance(exit_code, int) and exit_code != 0)
                )
                tool_event: dict[str, Any] = {
                    "toolCallId": tool_call_id,
                    "name": str(data.get("name") or ""),
                    "failed": failed,
                    "output": data.get("content"),
                }
                if isinstance(exit_code, int):
                    tool_event["exitCode"] = exit_code
                self.rpc.emit_event("tool.ended", session_id, **tool_event)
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
