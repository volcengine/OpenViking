"""QueueFS v1 enqueue envelope; metadata stays outside the application payload."""

import struct
from uuid import UUID, uuid4


def validate_message_keys(group_key: str | None, serial_key: str | None) -> None:
    if group_key is not None and serial_key is not None:
        raise ValueError("group_key and serial_key are mutually exclusive")
    for key in (group_key, serial_key):
        if key is not None and (not isinstance(key, str) or not 1 <= len(key.encode()) <= 4096):
            raise ValueError("message keys must contain 1..4096 UTF-8 bytes")


def encode_enqueue(
    payload: bytes,
    group_key: str | None,
    serial_key: str | None,
    message_id: UUID | None = None,
    retry_of: UUID | None = None,
) -> tuple[str, bytes]:
    validate_message_keys(group_key, serial_key)
    message_id = message_id or uuid4()
    kind, key = (2, group_key) if group_key is not None else (3, serial_key)
    value = key.encode() if key is not None else b""
    tlv = struct.pack("!HHI", kind, 1, len(value)) + value if key is not None else b""
    if retry_of is not None:
        if serial_key is None:
            raise ValueError("QueueFS replacements need a serial key")
        tlv += struct.pack("!HHI16s", 4, 1, 16, retry_of.bytes)
    header = struct.pack("!4sHHI16s", b"QFSE", 1, 0, 28 + len(tlv), message_id.bytes)
    return str(message_id), header + tlv + payload
