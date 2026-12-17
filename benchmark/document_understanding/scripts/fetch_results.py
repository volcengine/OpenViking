"""Batch-download completed Markdown predictions from an existing JSONL manifest.

This is an operator-facing helper, not part of the `python run.py` pipeline.
It reuses the `download()` function also imported by `parse.py`; the CLI is
useful when you already have task IDs from another run and only need to
refresh the Markdown artifacts.
"""

import argparse
import hashlib
import http.client
import json
import os
import sys
import tempfile
import time
from pathlib import Path
from urllib.error import HTTPError, URLError
from urllib.parse import urlsplit
from urllib.request import urlopen


def download(url):
    for attempt in range(3):
        delay = 2**attempt
        try:
            with urlopen(url, timeout=30) as response:
                if response.headers.get_content_type() in ("text/html", "application/json"):
                    raise ValueError("Expected a raw Markdown response")
                data = response.read()
                size = response.headers.get("Content-Length")
                if size and len(data) != int(size):
                    raise http.client.IncompleteRead(data)
                if not data.decode("utf-8-sig").strip():
                    raise ValueError("Empty prediction")
                return data
        except HTTPError as e:
            e.close()
            if attempt == 2 or e.code not in (408, 429, 500, 502, 503, 504):
                raise
            wait = e.headers.get("Retry-After", "")
            if wait.isdecimal():
                if int(wait) > 120:
                    raise
                delay = max(delay, int(wait))
        except (URLError, TimeoutError, ConnectionError, http.client.IncompleteRead):
            if attempt == 2:
                raise
        time.sleep(delay)
    raise RuntimeError("download failed after all retries")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("manifest", type=Path)
    parser.add_argument("output", type=Path)
    args = parser.parse_args()
    entries = {}
    for line in args.manifest.read_text(encoding="utf-8").splitlines():
        if not line.strip():
            continue
        row = json.loads(line)
        name, url = row["name"], row["url"]
        if Path(name).name != name or not name.endswith(".md") or name in entries:
            parser.error("Expected unique Markdown basenames")
        if urlsplit(url).scheme not in ("https", "http") or not urlsplit(url).hostname:
            parser.error("Expected an HTTP(S) result URL")
        entries[name] = url
    if not entries:
        parser.error("Empty manifest")
    args.output.mkdir(parents=True, exist_ok=True)
    extra = {p.name for p in args.output.glob("*.md")} - entries.keys()
    if extra:
        parser.error("Output contains predictions outside this manifest")
    state = args.output / ".download-state.json"
    cache = json.loads(state.read_text()) if state.exists() else {}
    failed = []
    for name, url in entries.items():
        path = args.output / name
        source = hashlib.sha256(url.encode()).hexdigest()
        if path.exists() and cache.get(name) == [
            source,
            hashlib.sha256(path.read_bytes()).hexdigest(),
        ]:
            continue
        try:
            data = download(url)
            with tempfile.NamedTemporaryFile(dir=args.output, delete=False) as f:
                f.write(data)
            os.replace(f.name, path)
            cache[name] = [source, hashlib.sha256(data).hexdigest()]
            tmp = state.with_suffix(".tmp")
            tmp.write_text(json.dumps(cache))
            tmp.replace(state)
        except (HTTPError, URLError, OSError, ValueError, http.client.HTTPException) as e:
            failed.append(name)
            print(name, type(e).__name__, getattr(e, "code", ""), file=sys.stderr)
    print(f"{len(entries) - len(failed)}/{len(entries)} ready")
    return bool(failed)


if __name__ == "__main__":
    sys.exit(main())
