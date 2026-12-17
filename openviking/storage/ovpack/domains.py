"""Business domains carried by the existing OVPack format."""

from __future__ import annotations

from openviking_cli.exceptions import InvalidArgumentError, UnimplementedError

BACKUP_TYPES = ("data", "full")


def normalize_backup_type(value):
    if value == "full":
        raise UnimplementedError("OVPack type full is not implemented")
    if value not in BACKUP_TYPES:
        raise InvalidArgumentError("type must be data or full")
    return value
