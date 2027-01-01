#!/usr/bin/env python3
"""Upload the built docs site to TOS, sending only objects whose content changed.

The bucket is far from GitHub's runners, so bytes are what a deploy waits for.
One listing returns every object's ETag. Files whose ETag already matches are
skipped; nothing is ever deleted.

An ETag covers content, not headers: after changing a header below, run the
workflow by hand with `full` enabled to rewrite every object.
"""

import argparse
import hashlib
import mimetypes
import sys
import time
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass
from pathlib import Path

import boto3
from boto3.s3.transfer import TransferConfig
from botocore.config import Config
from botocore.exceptions import BotoCoreError, ClientError

# The part size decides the ETag of a multipart object, so it must stay the one
# the published objects were uploaded with (also the AWS CLI's default).
PART_SIZE = 8 * 1024 * 1024

REVALIDATE = "public, max-age=0, must-revalidate"
IMMUTABLE = "public, max-age=31536000, immutable"
NO_STORE = "no-store, no-cache, must-revalidate, max-age=0"

HTML = "text/html; charset=utf-8"
AGENT_TYPES = {
    ".json": "application/json; charset=utf-8",
    ".md": "text/markdown; charset=utf-8",
}


@dataclass(frozen=True)
class Upload:
    path: Path
    key: str
    headers: dict


def headers_for(rel: str) -> dict:
    content_type = mimetypes.guess_type(rel)[0]
    headers = {"ContentType": content_type} if content_type else {}
    if rel.startswith("assets/"):
        headers["CacheControl"] = IMMUTABLE
    elif rel.startswith("agents/"):
        headers["CacheControl"] = NO_STORE
        agent_type = AGENT_TYPES.get(Path(rel).suffix)
        if agent_type:
            headers.update(ContentType=agent_type, ContentDisposition="inline")
    else:
        headers["CacheControl"] = REVALIDATE
    return headers


def has_alias(rel: str) -> bool:
    """Whether an .html page is also published under its extensionless URL."""
    if not rel.endswith(".html"):
        return False
    if rel.startswith("ui/"):
        # Directory index pages keep their index route, and no object may be
        # created at /ui, where it would shadow the prefix.
        return rel != "ui/404.html" and not rel.endswith("/index.html")
    return rel not in ("index.html", "404.html")


def plan(dist: Path) -> list[tuple[str, list[Upload]]]:
    """Group uploads into phases; each finishes before the next one starts.

    Assets go before the HTML that loads them: a page whose new HTML lands
    before its chunk renders VitePress's 404 until the chunk arrives.
    """
    assets, ui_files, site, ui_html, aliases = [], [], [], [], []
    for path in sorted(p for p in dist.rglob("*") if p.is_file()):
        rel = path.relative_to(dist).as_posix()
        if rel.startswith("dl/"):  # Published by its own ordered step.
            continue
        upload = Upload(path, rel, headers_for(rel))
        if rel.startswith("assets/"):
            assets.append(upload)
        elif rel.startswith("ui/"):
            (ui_html if rel.endswith(".html") else ui_files).append(upload)
        else:
            site.append(upload)
        if has_alias(rel):
            alias_headers = {"ContentType": HTML, "CacheControl": REVALIDATE}
            aliases.append(Upload(path, rel.removesuffix(".html"), alias_headers))
    return [
        ("assets", assets),
        ("UI files", ui_files),
        ("site", site),
        ("UI pages", ui_html),
        ("clean URLs", aliases),
    ]


def etag(path: Path) -> str:
    """The ETag the object gets when uploaded with PART_SIZE parts."""
    if path.stat().st_size < PART_SIZE:
        return hashlib.md5(path.read_bytes()).hexdigest()
    parts = []
    with path.open("rb") as file:
        while chunk := file.read(PART_SIZE):
            parts.append(hashlib.md5(chunk).digest())
    return f"{hashlib.md5(b''.join(parts)).hexdigest()}-{len(parts)}"


def published_etags(client, bucket: str) -> dict[str, str]:
    etags = {}
    for page in client.get_paginator("list_objects_v2").paginate(Bucket=bucket):
        for item in page.get("Contents", []):
            etags[item["Key"]] = item["ETag"].strip('"')
    return etags


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("dist", type=Path)
    parser.add_argument("--bucket", required=True)
    parser.add_argument("--endpoint-url", required=True)
    parser.add_argument("--concurrency", type=int, default=32)
    parser.add_argument("--full", action="store_true", help="upload unchanged files too")
    args = parser.parse_args()

    if not (args.dist / "index.html").is_file():
        parser.error(f"{args.dist} is not a built site")

    client = boto3.client(
        "s3",
        endpoint_url=args.endpoint_url,
        config=Config(
            s3={"addressing_style": "virtual"},
            max_pool_connections=args.concurrency * 2,
            retries={"mode": "standard", "max_attempts": 5},
        ),
    )
    transfer = TransferConfig(
        multipart_threshold=PART_SIZE, multipart_chunksize=PART_SIZE, max_concurrency=4
    )

    published = {}
    if not args.full:
        try:
            published = published_etags(client, args.bucket)
        except (BotoCoreError, ClientError) as error:
            print(f"::warning::Listing the bucket failed, uploading every file: {error}")

    def send(upload: Upload) -> str | None:
        try:
            client.upload_file(
                str(upload.path),
                args.bucket,
                upload.key,
                ExtraArgs=upload.headers,
                Config=transfer,
            )
        except Exception as error:  # Report every failed object, not just the first.
            return f"{upload.key}: {error}"
        return None

    with ThreadPoolExecutor(args.concurrency) as pool:
        for name, uploads in plan(args.dist):
            started = time.monotonic()
            changed = [u for u in uploads if published.get(u.key) != etag(u.path)]
            errors = [error for error in pool.map(send, changed) if error]
            size = sum(u.path.stat().st_size for u in changed) / 1e6
            print(
                f"{name}: uploaded {len(changed)} of {len(uploads)} files, "
                f"{size:.1f} MB in {time.monotonic() - started:.0f}s",
                flush=True,
            )
            if errors:
                print("\n".join(f"::error::{error}" for error in errors))
                return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
