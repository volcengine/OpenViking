"""Business domains carried by the existing OVPack format."""

from __future__ import annotations

import asyncio
import tempfile
from contextlib import asynccontextmanager

from openviking.storage.ovpack.accounts import write_account_snapshot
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
    if selected == "account":
        raise UnimplementedError("OVPack account restore is not implemented")
    return selected


@asynccontextmanager
async def account_snapshot_file(snapshot):
    with tempfile.TemporaryDirectory(prefix="ovpack-account-") as directory:
        path = await asyncio.to_thread(
            write_account_snapshot, f"{directory}/account.jsonl", snapshot
        )
        yield path
