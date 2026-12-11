# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""MinerU 4.x (``/v1``) document conversion.

MinerU 4.0 serves a synchronous ``POST /v1/file_parse`` on the API server:
multipart field ``files``, options in the query string, and a result that is
either a ZIP attachment or inline JSON. MinerU 4.1 and later kept ``/v1/tasks``
as the shared contract and moved ``/v1/file_parse`` to a separate service, so
the parser submits a JSON manifest, uploads the PDF to the returned URL, polls
the task, and downloads the per-file result. Both variants publish the same
archive layout: ``markdown.md`` plus ``images/``.
"""

import asyncio
import io
import time
import zipfile
from pathlib import Path
from typing import Any

import httpx

from openviking.service.mineru_preflight import VARIANT_TASKS, MinerUProtocol
from openviking.utils.zip_safe import iter_safe_zip_members
from openviking_cli.utils import get_logger
from openviking_cli.utils.config.parser_config import PDFConfig

logger = get_logger(__name__)

POLL_INTERVAL = 0.5
TERMINAL_FAILURES = {"failed", "failure", "error", "canceled", "cancelled", "aborted"}
PENDING_STATES = {"waiting-file", "prepared", "submitting", "pending", "running", "converting"}


class MinerUError(ValueError):
    """A MinerU v1 request or result was rejected."""


async def convert_pdf_v1(
    client: httpx.AsyncClient,
    base: str,
    pdf_path: Path,
    config: PDFConfig,
    protocol: MinerUProtocol,
) -> tuple[str, dict[str, Any], dict[str, Any]]:
    """Convert one PDF through the MinerU 4.x API.

    Returns the Markdown, a mapping of archive-relative image paths to bytes,
    and metadata for the parse result.
    """
    if protocol.variant == VARIANT_TASKS:
        archive, inline, meta = await _parse_with_tasks(client, base, pdf_path, config)
    else:
        archive, inline, meta = await _parse_synchronously(client, base, pdf_path, config)

    if archive is not None:
        markdown, images = _read_archive(archive)
    else:
        markdown, images = inline or "", {}
    meta.setdefault("api_version", protocol.version)
    return markdown, images, meta


async def _parse_synchronously(
    client: httpx.AsyncClient, base: str, pdf_path: Path, config: PDFConfig
) -> tuple[bytes | None, str | None, dict[str, Any]]:
    """MinerU 4.0: one synchronous request, or a task follow-up after a 202."""
    params = {
        "response_format": "zip",
        "wait_timeout": str(max(1, min(int(config.mineru_timeout), 3600))),
        "ocr_mode": config.mineru_ocr_mode,
        "output_formats": "zip",
    }
    if config.mineru_tier:
        params["tier"] = config.mineru_tier
    if config.mineru_page_range:
        params["page_range"] = config.mineru_page_range

    with pdf_path.open("rb") as source:
        response = await client.post(
            f"{base}/v1/file_parse",
            params=params,
            files={"files": (pdf_path.name, source, "application/pdf")},
        )

    meta: dict[str, Any] = {"api_mode": "v1", "backend": config.mineru_tier}
    if response.status_code == 202:
        task_id = _json_payload(response).get("task_id")
        if not isinstance(task_id, str) or not task_id:
            raise MinerUError("MinerU did not return a task ID for the queued parse")
        meta["task_id"] = task_id
        response = await _await_task_result(client, base, task_id, config)

    _raise_for_error(response, f"{base}/v1/file_parse")

    if _is_zip(response):
        return response.content, None, meta

    payload = _json_payload(response)
    meta.update(task_id=payload.get("task_id") or meta.get("task_id"))
    files = payload.get("files") or []
    entry = files[0] if files else {}
    _raise_for_file_error(entry, pdf_path)
    content = entry.get("content")
    markdown = content.get("markdown") if isinstance(content, dict) else None
    if not isinstance(markdown, str):
        raise MinerUError("MinerU returned no Markdown for the parsed document")
    return None, markdown, meta


async def _await_task_result(
    client: httpx.AsyncClient, base: str, task_id: str, config: PDFConfig
) -> httpx.Response:
    deadline = time.monotonic() + config.mineru_timeout
    url = f"{base}/v1/tasks/{task_id}/result"
    while (remaining := deadline - time.monotonic()) > 0:
        response = await client.get(
            url, params={"response_format": "zip"}, timeout=min(remaining, config.mineru_timeout)
        )
        if response.status_code != 202:
            return response
        await asyncio.sleep(min(POLL_INTERVAL, max(0.0, deadline - time.monotonic())))
    raise TimeoutError(f"MinerU task {task_id} did not finish within {config.mineru_timeout}s")


async def _parse_with_tasks(
    client: httpx.AsyncClient, base: str, pdf_path: Path, config: PDFConfig
) -> tuple[bytes | None, str | None, dict[str, Any]]:
    """MinerU 4.1+: JSON manifest, upload to the signed URL, then poll."""
    manifest: dict[str, Any] = {
        "files": [{"file_name": pdf_path.name}],
        "output_formats": ["default"],
        "ocr_mode": config.mineru_ocr_mode,
    }
    manifest["files"][0]["bytes"] = pdf_path.stat().st_size
    if config.mineru_tier:
        manifest["tier"] = config.mineru_tier
    if config.mineru_page_range:
        manifest["page_range"] = config.mineru_page_range

    created = await client.post(f"{base}/v1/tasks", json=manifest)
    _raise_for_error(created, f"{base}/v1/tasks")
    task = _json_payload(created)
    task_id = task.get("task_id")
    files = task.get("files") or []
    if not isinstance(task_id, str) or not task_id or not files:
        raise MinerUError("MinerU did not return a task ID and file entry")
    file_entry = files[0]

    upload = file_entry.get("upload") or {}
    upload_url = upload.get("url") if isinstance(upload, dict) else None
    if not upload_url:
        raise MinerUError("MinerU did not return an upload URL for the document")
    upload_url = _absolute_url(upload_url, base)
    payload = await asyncio.to_thread(pdf_path.read_bytes)
    uploaded = await client.put(
        upload_url,
        content=payload,
        headers={"Content-Type": "application/octet-stream"},
    )
    _raise_for_error(uploaded, "MinerU upload URL")

    meta: dict[str, Any] = {
        "api_mode": "v1",
        "backend": config.mineru_tier,
        "task_id": task_id,
    }
    deadline = time.monotonic() + config.mineru_timeout
    while (remaining := deadline - time.monotonic()) > 0:
        detail = await client.get(f"{base}/v1/tasks/{task_id}", timeout=remaining)
        _raise_for_error(detail, f"{base}/v1/tasks/{task_id}")
        files = _json_payload(detail).get("files") or []
        entry = files[0] if files else {}
        status = str(entry.get("status") or "").lower()
        _raise_for_file_error(entry, pdf_path)
        if status == "completed":
            result_url = entry.get("result_url")
            if not isinstance(result_url, str) or not result_url:
                raise MinerUError("MinerU marked the document complete without a result URL")
            archive = await client.get(_absolute_url(result_url, base), timeout=remaining)
            _raise_for_error(archive, "MinerU result URL")
            if _is_zip(archive):
                return archive.content, None, meta
            markdown = _json_payload(archive).get("markdown")
            if not isinstance(markdown, str):
                raise MinerUError("MinerU returned no Markdown for the parsed document")
            return None, markdown, meta
        if status not in PENDING_STATES:
            raise MinerUError(f"MinerU task {task_id} stopped in state {status or 'unknown'!r}")
        await asyncio.sleep(min(POLL_INTERVAL, max(0.0, deadline - time.monotonic())))
    raise TimeoutError(f"MinerU task {task_id} did not finish within {config.mineru_timeout}s")


def _read_archive(content: bytes) -> tuple[str, dict[str, bytes]]:
    """Read Markdown and images from a MinerU result archive."""
    with zipfile.ZipFile(io.BytesIO(content)) as archive:
        members = {
            path: member
            for path, member in iter_safe_zip_members(archive)
            if not member.filename.endswith(("/", "\\"))
        }
        markdown_path = next(
            (path for path in members if Path(path.as_posix()).name == "markdown.md"),
            None,
        )
        if markdown_path is None:
            markdown_path = next(
                (path for path in members if Path(path.as_posix()).suffix == ".md"), None
            )
        if markdown_path is None:
            raise MinerUError("MinerU result archive has no Markdown file")
        markdown = archive.read(members[markdown_path]).decode("utf-8", errors="replace")
        images = {
            path.as_posix(): archive.read(member)
            for path, member in members.items()
            if path.as_posix().startswith("images/")
        }
    return markdown, images


def _absolute_url(url: str, base: str) -> str:
    """Accept the absolute URLs MinerU returns and fall back for relative ones."""
    return f"{base}{url}" if url.startswith("/") else url


def _is_zip(response: httpx.Response) -> bool:
    content_type = response.headers.get("content-type", "")
    return "zip" in content_type or response.content[:2] == b"PK"


def _json_payload(response: httpx.Response) -> dict[str, Any]:
    try:
        payload = response.json()
    except ValueError as exc:
        raise MinerUError("MinerU returned a response that is not JSON") from exc
    return payload if isinstance(payload, dict) else {}


def _raise_for_error(response: httpx.Response, target: str) -> None:
    if response.status_code < 400:
        return
    detail = ""
    try:
        payload = response.json()
    except ValueError:
        detail = response.text[:200]
    else:
        if isinstance(payload, dict):
            error = payload.get("error")
            if isinstance(error, dict):
                detail = str(error.get("message") or error.get("code") or "")
            detail = detail or str(payload.get("message") or payload.get("msg") or "")
    suffix = f": {detail}" if detail else ""
    raise MinerUError(
        f"MinerU rejected the request to {target} (HTTP {response.status_code}){suffix}"
    )


def _raise_for_file_error(entry: dict[str, Any], pdf_path: Path) -> None:
    error = entry.get("error")
    status = str(entry.get("status") or "").lower()
    if isinstance(error, dict):
        error = error.get("message") or error.get("code")
    if error or status in TERMINAL_FAILURES:
        raise MinerUError(
            f"MinerU failed to convert {pdf_path.name}: {error or status or 'unknown error'}"
        )
