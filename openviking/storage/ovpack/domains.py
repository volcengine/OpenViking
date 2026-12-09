"""Business domains carried by the existing OVPack format."""

from __future__ import annotations

import asyncio
import shutil
import tempfile
import zipfile
from contextlib import asynccontextmanager

from openviking.storage.ovpack.accounts import read_account_snapshot, write_account_snapshot
from openviking.storage.ovpack.format import internal_zip_path, sha256_file
from openviking_cli.exceptions import InvalidArgumentError, UnimplementedError

ACCOUNT_PATH = "_ovpack/account.jsonl"
BACKUP_TYPES = ("data", "account", "full")


def normalize_backup_type(value):
    if value == "full":
        raise UnimplementedError("OVPack type full is not implemented")
    if value not in BACKUP_TYPES:
        raise InvalidArgumentError("type must be data, account, or full")
    return value


def restore_type(manifest, requested=None, data_options=()):
    source = normalize_backup_type(manifest.get("type", "data"))
    selected = source if requested is None else normalize_backup_type(requested)
    if selected != source:
        raise InvalidArgumentError(f"Cannot restore type {selected} from a {source} package")
    if selected == "account" and data_options:
        raise InvalidArgumentError(
            "Data options are not valid for type account: " + ", ".join(data_options)
        )
    return selected


@asynccontextmanager
async def account_snapshot_file(snapshot):
    with tempfile.TemporaryDirectory(prefix="ovpack-account-") as directory:
        path = await asyncio.to_thread(
            write_account_snapshot, f"{directory}/account.jsonl", snapshot
        )
        yield path


def read_archive_account(sources, expected=None):
    """Concatenate validated part fragments, then preflight all JSONL references."""
    with tempfile.TemporaryDirectory(prefix="ovpack-account-read-") as directory:
        path = f"{directory}/account.jsonl"
        found = False
        with open(path, "wb") as target:
            for archive, base_name, manifest in sources:
                if "account" not in manifest:
                    continue
                found = True
                with zipfile.ZipFile(archive) as zf:
                    with zf.open(internal_zip_path(base_name, ACCOUNT_PATH)) as member:
                        shutil.copyfileobj(member, target)
        if not found:
            raise InvalidArgumentError("Account package is missing account.jsonl")
        if expected is not None:
            size, digest = sha256_file(path)
            if expected != {"size": size, "sha256": digest}:
                raise InvalidArgumentError("OVPack bundle account checksum does not match")
        return read_account_snapshot(path)
