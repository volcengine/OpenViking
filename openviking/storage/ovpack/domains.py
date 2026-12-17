"""Business domains carried by the existing OVPack format."""

from __future__ import annotations

import asyncio
import hashlib
import tempfile
import zipfile
from contextlib import asynccontextmanager, nullcontext

from openviking.service.task_tracker_concurrency import run_to_completion
from openviking.storage.ovpack.accounts import read_account_snapshot, write_account_snapshot
from openviking.storage.ovpack.format import (
    OVPACK_IO_CHUNK_SIZE,
    internal_zip_path,
    normalize_sha256,
)
from openviking_cli.exceptions import InvalidArgumentError, UnimplementedError

ACCOUNT_PATH = "_ovpack/account.jsonl"
BACKUP_TYPES = ("data", "account", "full")


def normalize_backup_type(value):
    if value == "full":
        raise UnimplementedError("OVPack type full is not implemented")
    if value not in BACKUP_TYPES:
        raise InvalidArgumentError("type must be data, account, or full")
    return value


def restore_type(manifest, *, backup_type=None, on_conflict=None, vector_mode=None, acl_mode=None):
    source = normalize_backup_type(manifest.get("type", "data"))
    if backup_type is not None and normalize_backup_type(backup_type) != source:
        raise InvalidArgumentError(
            f"Requested restore type {backup_type!r} does not match manifest type {source!r}",
            details={"requested_type": backup_type, "manifest_type": source},
        )
    invalid_options = [
        name
        for name, value in (
            ("on_conflict", on_conflict),
            ("vector_mode", vector_mode),
            ("acl_mode", acl_mode),
        )
        if value is not None
    ]
    if source == "account" and invalid_options:
        raise InvalidArgumentError(
            "Data options are not valid for type account: " + ", ".join(invalid_options)
        )
    return source


@asynccontextmanager
async def account_snapshot_file(snapshot):
    with tempfile.TemporaryDirectory(prefix="ovpack-account-") as directory:
        # Keep the temporary directory alive until the worker finishes, even on cancellation.
        path = await run_to_completion(
            lambda: asyncio.to_thread(
                write_account_snapshot, f"{directory}/account.jsonl", snapshot
            )
        )
        yield path


def read_archive_account(sources, expected=None):
    """Copy account fragments from paths or borrowed ZIP readers before parsing."""
    with tempfile.TemporaryDirectory(prefix="ovpack-account-read-") as directory:
        path = f"{directory}/account.jsonl"
        found = False
        size, digest = 0, hashlib.sha256()
        with open(path, "wb") as target:
            for archive, base_name, manifest in sources:
                if "account" not in manifest:
                    continue
                found = True
                # A borrowed reader retains the exact single-file snapshot that
                # was validated, even if another backup replaces its path.
                with (
                    nullcontext(archive)
                    if isinstance(archive, zipfile.ZipFile)
                    else zipfile.ZipFile(archive)
                ) as zf:
                    with zf.open(internal_zip_path(base_name, ACCOUNT_PATH)) as member:
                        while chunk := member.read(OVPACK_IO_CHUNK_SIZE):
                            target.write(chunk)
                            size += len(chunk)
                            digest.update(chunk)
        if not found:
            raise InvalidArgumentError("Account package is missing account.jsonl")
        if expected is not None:
            expected_digest = normalize_sha256(
                expected["sha256"], field="account.sha256", path=ACCOUNT_PATH
            )
            if expected["size"] != size or expected_digest != digest.hexdigest():
                raise InvalidArgumentError("OVPack account checksum does not match")
        return read_account_snapshot(path)
