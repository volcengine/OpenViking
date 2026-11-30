# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Account credentials shared by relational and HTTP stores.

Keep the deployed SQL format, key decoding and owner AAD stable. This module
does not depend on SQL or the transport's optional Task field encryption.
"""

import base64
import binascii
import hashlib
import hmac
import secrets

from cryptography.exceptions import InvalidTag
from cryptography.hazmat.primitives.ciphers.aead import AESGCM

from openviking_cli.exceptions import InvalidArgumentError

DIGEST_CREDENTIAL_PREFIX = "sha256:v1:"
ENCRYPTED_CREDENTIAL_PREFIX = "aesgcm:v1:"


def credential_digest(api_key: str) -> str:
    """Index the complete high-entropy API key."""
    return hashlib.sha256(api_key.encode()).hexdigest()


class AccountCredentialCodec:
    def __init__(
        self,
        storage: object = "hash",
        encryption_key: object = None,
        *,
        provider_name: str = "account",
    ) -> None:
        if storage not in {"hash", "encrypted"}:
            raise InvalidArgumentError("credential_storage must be 'hash' or 'encrypted'")
        self._storage = storage
        self._cipher = self.new_cipher(encryption_key)
        if storage == "encrypted" and self._cipher is None:
            raise InvalidArgumentError(
                f"encrypted {provider_name} credential storage requires credential_encryption_key"
            )

    @staticmethod
    def new_cipher(encryption_key: object) -> AESGCM | None:
        if encryption_key is None:
            return None
        if not isinstance(encryption_key, str):
            raise InvalidArgumentError("credential_encryption_key must be base64-encoded")
        try:
            key = base64.b64decode(encryption_key.encode(), altchars=b"-_", validate=True)
        except (binascii.Error, ValueError, UnicodeError) as exc:
            raise InvalidArgumentError("credential_encryption_key must be base64-encoded") from exc
        if len(key) != 32:
            raise InvalidArgumentError("credential_encryption_key must decode to exactly 32 bytes")
        return AESGCM(key)

    @staticmethod
    def associated_data(account_id: str, user_id: str) -> bytes:
        return f"{account_id}\0{user_id}".encode()

    def encode(self, account_id: str, user_id: str, api_key: str) -> str:
        if self._storage == "hash":
            return DIGEST_CREDENTIAL_PREFIX + credential_digest(api_key)
        assert self._cipher is not None
        nonce = secrets.token_bytes(12)
        ciphertext = self._cipher.encrypt(
            nonce, api_key.encode(), self.associated_data(account_id, user_id)
        )
        return ENCRYPTED_CREDENTIAL_PREFIX + base64.urlsafe_b64encode(nonce + ciphertext).decode()

    def decrypt(self, account_id: str, user_id: str, material: str) -> str | None:
        if self._cipher is None or not material.startswith(ENCRYPTED_CREDENTIAL_PREFIX):
            return None
        try:
            payload = base64.urlsafe_b64decode(
                material[len(ENCRYPTED_CREDENTIAL_PREFIX) :].encode()
            )
            return self._cipher.decrypt(
                payload[:12], payload[12:], self.associated_data(account_id, user_id)
            ).decode()
        except (InvalidTag, ValueError, UnicodeError):
            return None

    def matches(self, account_id: str, user_id: str, material: str, api_key: str) -> bool:
        if material.startswith(DIGEST_CREDENTIAL_PREFIX):
            return hmac.compare_digest(
                material, DIGEST_CREDENTIAL_PREFIX + credential_digest(api_key)
            )
        plaintext = self.decrypt(account_id, user_id, material)
        return plaintext is not None and hmac.compare_digest(plaintext, api_key)

    @staticmethod
    def fingerprint(material: str) -> str:
        """Hash the persisted material without decoding or re-encrypting it."""
        return hashlib.sha256(material.encode()).hexdigest()
