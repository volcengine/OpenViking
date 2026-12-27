"""Submit source documents and save one Markdown prediction per document."""

import argparse
import hashlib
import http.client
import json
import math
import os
import sys
import time
from concurrent.futures import FIRST_COMPLETED, ThreadPoolExecutor, wait
from contextlib import closing
from getpass import getpass
from pathlib import Path
from threading import Event, Lock
from urllib.error import HTTPError, URLError
from urllib.parse import quote, unquote, urlsplit
from urllib.request import HTTPRedirectHandler, Request, build_opener

from fetch_results import download

BASE = "https://api.vikingdb.cn-beijing.volces.com/understanding-api"
FULL_PAGE_COUNT = 1651
ARTIFACT_TYPE = "md"
PENDING = {"queued", "in_progress"}
AUDIT_LOCK = Lock()


def audit(out, name, event, **fields):
    record = {"time": time.time(), "image": name, "event": event, **fields}
    with AUDIT_LOCK:
        with (out / ".events.jsonl").open("a", encoding="utf-8") as log:
            log.write(json.dumps(record, ensure_ascii=False) + "\n")


TERMINAL_FAILURE = {"failed", "cancelled", "canceled", "incomplete", "expired"}


class ApiError(Exception):
    def __init__(self, status, scope, code, retry_after):
        self.status = status
        self.scope = scope
        self.code = code
        self.retry_after = retry_after
        super().__init__(f"HTTP {status}" + (f" ({code})" if code else ""))


class SubmissionGate:
    """Share POST pacing and rate-limit backoff across all page workers."""

    def __init__(self, interval, interrupted):
        self.interval = interval
        self.interrupted = interrupted
        self.lock = Lock()
        self.next_submit = 0.0

    def acquire(self):
        with self.lock:
            if self.interrupted.wait(max(0, self.next_submit - time.monotonic())):
                raise InterruptedError("submission interrupted")
            self.next_submit = time.monotonic() + self.interval

    def defer(self, seconds):
        with self.lock:
            self.next_submit = max(self.next_submit, time.monotonic() + seconds)


def submit_page(base, key, payload, out, name, interrupted, gate=None):
    for attempt in range(1, 6):
        if gate:
            gate.acquire()
        audit(out, name, "submit_attempt", attempt=attempt)
        try:
            return request_json(base + "/api/v3/responses", key, 90, payload)
        except ApiError as exc:
            # A timeout may have been accepted; only retry explicit HTTP 429 rejections.
            if exc.status != 429 or exc.scope == "daily" or attempt == 5:
                raise
            delay = max(2**attempt, exc.retry_after)
            audit(
                out,
                name,
                "submit_rate_limited",
                attempt=attempt,
                retry_seconds=delay,
                error_code=exc.code,
                scope=exc.scope,
            )
            if gate:
                gate.defer(delay)
            elif interrupted.wait(delay):
                raise InterruptedError("submission interrupted")
    raise RuntimeError("submit failed after all retries")


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def error_code(body):
    error = body.get("error")
    code = error.get("code") if isinstance(error, dict) else None
    return code if isinstance(code, str) and code.replace("_", "").isalnum() else None


def request_json(url, key, timeout, payload=None):
    request = Request(url, headers={"Authorization": f"Bearer {key}"})
    if payload is not None:
        request.data = json.dumps(payload).encode()
        request.add_header("Content-Type", "application/json")
    try:
        with build_opener(NoRedirect()).open(request, timeout=timeout) as response:
            body = json.load(response)
    except HTTPError as exc:
        with closing(exc):
            try:
                body = json.load(exc)
            except (ValueError, UnicodeError):
                body = None
        scope = exc.headers.get("X-RateLimit-Scope")
        code = error_code(body) if isinstance(body, dict) else None
        retry_after = exc.headers.get("Retry-After", "")
        raise ApiError(
            exc.code,
            scope if scope in {"daily", "request"} else None,
            code,
            int(retry_after) if retry_after.isdecimal() else 0,
        ) from None
    if not isinstance(body, dict):
        raise ValueError("Expected a JSON object")
    return body


def artifact_url(body, artifact_type):
    for message in body.get("output") or []:
        for item in message.get("content") or []:
            url = item.get("text")
            if (
                item.get("type") == artifact_type
                and isinstance(url, str)
                and urlsplit(url).scheme in {"https", "http"}
            ):
                return url
    return None


def markdown_url(body):
    return artifact_url(body, "md")


def result_url(base, task_id):
    return f"{base.rstrip('/')}/api/v3/responses/{quote(task_id, safe='')}?output_format=raw"


def save(path, data):
    tmp = path.with_suffix(path.suffix + ".tmp")
    tmp.write_bytes(data)
    tmp.replace(path)


class FailedTask(ValueError):
    """A confirmed failed server task can be safely replaced."""


def parse_with_recovery(name, url, out, key, interrupted, gate, retries):
    for attempt in range(retries + 1):
        try:
            return parse_page(name, url, out, key, interrupted, gate)
        except FailedTask:
            if attempt == retries:
                raise
            delay = min(30, 2 ** (attempt + 1))
            audit(
                out,
                name,
                "recovery_scheduled",
                recovery_attempt=attempt + 1,
                max_retries=retries,
                delay_seconds=delay,
            )
            if interrupted.wait(delay):
                raise InterruptedError("recovery interrupted")
    raise RuntimeError("recovery exhausted all retries")


def parse_page(name, url, out, key, interrupted, gate=None):
    started = time.monotonic()
    state_path = out / ".tasks" / (name + ".json")
    dest = out / (Path(name).stem + ".md")
    source = hashlib.sha256(url.encode()).hexdigest()
    state = json.loads(state_path.read_text()) if state_path.exists() else {}
    if state and state["source"] != source:
        raise ValueError("input changed; use a new output directory")
    base = os.environ.get("UNDERSTANDING_BASE", BASE).rstrip("/")
    if state.get("base") and state["base"] != base:
        raise ValueError("service address changed; use a new output directory")
    if dest.exists() and state.get("sha256") == hashlib.sha256(dest.read_bytes()).hexdigest():
        audit(out, name, "skipped", task_id=state.get("id"), sha256=state["sha256"])
        return state
    if state.get("status") == "completed" and state.get("markdown_url"):
        return state
    if not state.get("id"):
        payload = {
            "input": [{"role": "user", "content": [{"type": "input_file", "file_url": url}]}],
            "output_format": "raw",
            "output_types": ["md"],
            "async": "enable",
            "store": True,
        }
        audit(out, name, "submit_started", source_sha256=source)
        body = submit_page(base, key, payload, out, name, interrupted, gate)
        if not body.get("id"):
            raise ValueError("submit response missing task ID")
        state = {"source": source, "id": body["id"], "base": base}
        audit(
            out, name, "submitted", task_id=body["id"], elapsed_seconds=time.monotonic() - started
        )
        save(state_path, json.dumps(state).encode())
    audit(out, name, "poll_started", task_id=state["id"])
    deadline = time.monotonic() + 900
    while time.monotonic() < deadline:
        if interrupted.is_set():
            return None
        try:
            body = request_json(result_url(base, state["id"]), key, 30)
        except ApiError as exc:
            if exc.status != 429 and not 500 <= exc.status < 600:
                raise
            interrupted.wait(min(max(2, exc.retry_after), max(0, deadline - time.monotonic())))
            continue
        except (URLError, TimeoutError):
            interrupted.wait(2)
            continue
        status = body.get("status")
        if status == "completed":
            link = markdown_url(body)
            if not link:
                raise ValueError("completed response missing Markdown URL")
            state.update(
                status="completed",
                markdown_url=link,
                parse_elapsed_seconds=time.monotonic() - started,
            )
            save(state_path, json.dumps(state).encode())
            audit(
                out,
                name,
                "parse_completed",
                task_id=state["id"],
                elapsed_seconds=state["parse_elapsed_seconds"],
            )
            return state
        if status in TERMINAL_FAILURE:
            audit(out, name, "terminal_failure", task_id=state["id"], status=status)
            state_path.unlink()
            error = FailedTask if status == "failed" else ValueError
            raise error(f"task {state['id']} ended with {status}")
        if status not in PENDING:
            raise ValueError("unexpected response status")
        interrupted.wait(2)
    raise TimeoutError("poll timed out; rerun to resume")


def download_page(name, state, out, key, interrupted):
    """Persist a completed task's artifact; never submit a replacement task."""
    if interrupted.is_set():
        raise InterruptedError("download interrupted")
    started = time.monotonic()
    state_path = out / ".tasks" / (name + ".json")
    audit(out, name, "download_started", task_id=state["id"])
    try:
        data = download(state["markdown_url"])
    except HTTPError as exc:
        if exc.code not in (401, 403, 404):
            raise
        # A signed artifact URL may expire between runs. Refresh through the
        # same completed task, never POST another parsing request.
        body = request_json(result_url(state["base"], state["id"]), key, 30)
        link = markdown_url(body)
        if body.get("status") != "completed" or not link:
            raise ValueError("cannot refresh Markdown URL for completed task") from None
        state["markdown_url"] = link
        save(state_path, json.dumps(state).encode())
        data = download(link)
    save(out / (Path(name).stem + ".md"), data)
    state["sha256"] = hashlib.sha256(data).hexdigest()
    save(state_path, json.dumps(state).encode())
    audit(
        out,
        name,
        "completed",
        task_id=state["id"],
        sha256=state["sha256"],
        download_elapsed_seconds=time.monotonic() - started,
    )


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("input", help="document URL, one URL per line, or JSONL manifest")
    parser.add_argument(
        "output",
        nargs="?",
        type=Path,
        default=Path("predictions"),
        help="directory for Markdown predictions",
    )
    parser.add_argument(
        "--concurrency",
        type=int,
        default=2,
        help="maximum in-flight parsing tasks, excluding downloads (default: 1)",
    )
    parser.add_argument(
        "--submit-interval",
        type=float,
        default=1.0,
        help="minimum seconds between POST submissions (default: 1)",
    )
    parser.add_argument(
        "--failed-retries",
        type=int,
        default=2,
        help="additional submissions after confirmed failed tasks (default: 2)",
    )
    args = parser.parse_args()
    if args.failed_retries < 0:
        parser.error("--failed-retries must be nonnegative")
    if not math.isfinite(args.submit_interval) or args.submit_interval < 0:
        parser.error("--submit-interval must be a finite nonnegative number")
    if args.concurrency < 1:
        parser.error("--concurrency must be a positive integer")
    if urlsplit(args.input).scheme in ("http", "https"):
        lines = [args.input]
    else:
        path = Path(args.input)
        if not path.is_file():
            parser.error("请输入公网文档 URL，或已有的清单文件路径")
        lines = path.read_text(encoding="utf-8-sig").splitlines()
    rows = []
    for line in lines:
        line = line.strip()
        if not line:
            continue
        if urlsplit(line).scheme in ("http", "https"):
            name = Path(unquote(urlsplit(line).path)).name or "document"
            rows.append({"image": name, "file_url": line})
        else:
            try:
                row = json.loads(line)
                if not isinstance(row, dict) or not all(
                    isinstance(row.get(k), str) for k in ("image", "file_url")
                ):
                    raise ValueError
            except ValueError:
                parser.error("每行填写一个公网 URL，或包含 image 和 file_url 的 JSON 对象")
            rows.append(row)
    stems = set()
    for row in rows:
        name, url = row["image"], row["file_url"]
        if (
            not name
            or name in {".", ".."}
            or Path(name).name != name
            or Path(name).stem in stems
            or urlsplit(url).scheme not in ("http", "https")
            or not urlsplit(url).hostname
        ):
            parser.error("expected a unique filename and HTTP(S) source URL per page")
        stems.add(Path(name).stem)
    if not rows:
        parser.error("empty input manifest")
    key = os.environ.get("UNDERSTANDING_API_KEY") or (
        getpass("Understanding API Key: ") if sys.stdin.isatty() else ""
    )
    if not key:
        parser.error("set UNDERSTANDING_API_KEY")
    (args.output / ".tasks").mkdir(parents=True, exist_ok=True)
    remaining = iter(rows)
    pending = {}
    downloads = {}
    finished = 0
    failed = False
    stop_submitting = False
    interrupted = Event()
    gate = SubmissionGate(args.submit_interval, interrupted)
    with (
        ThreadPoolExecutor(max_workers=4) as download_pool,
        ThreadPoolExecutor(max_workers=min(args.concurrency, len(rows))) as pool,
    ):
        try:
            while True:
                while not stop_submitting and len(pending) < args.concurrency:
                    row = next(remaining, None)
                    if row is None:
                        break
                    future = pool.submit(
                        parse_with_recovery,
                        row["image"],
                        row["file_url"],
                        args.output,
                        key,
                        interrupted,
                        gate,
                        args.failed_retries,
                    )
                    pending[future] = row["image"]
                if not pending and not downloads:
                    break
                done, _ = wait(set(pending) | set(downloads), return_when=FIRST_COMPLETED)
                for future in done:
                    is_download = future in downloads
                    name = downloads.pop(future) if is_download else pending.pop(future)
                    try:
                        result = future.result()
                        if not is_download and result is not None:
                            download_future = download_pool.submit(
                                download_page, name, result, args.output, key, interrupted
                            )
                            downloads[download_future] = name
                            continue
                        finished += 1
                        output_path = args.output / (Path(name).stem + ".md")
                        print(f"[{finished}/{len(rows)}] {output_path}", flush=True)
                    except (ApiError, OSError, ValueError, http.client.HTTPException) as exc:
                        failed = True
                        audit(
                            args.output,
                            name,
                            "client_error",
                            phase="download" if is_download else "parse",
                            error_type=type(exc).__name__,
                            http_status=getattr(exc, "status", None),
                            error_code=getattr(exc, "code", None),
                        )
                        if isinstance(exc, ApiError):
                            reason = str(exc)
                            if exc.code == "unsupported_feature":
                                reason += ": service does not support the requested raw Markdown output; contact the service provider"
                            if (
                                exc.status in (401, 403)
                                or exc.code == "unsupported_feature"
                                or exc.scope == "daily"
                            ):
                                stop_submitting = True
                        else:
                            reason = str(exc) if isinstance(exc, ValueError) else type(exc).__name__
                        print(f"{name}: {reason}", file=sys.stderr, flush=True)
        except KeyboardInterrupt:
            interrupted.set()
            raise
    return int(failed)


if __name__ == "__main__":
    sys.exit(main())
