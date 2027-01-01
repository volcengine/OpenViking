# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Account credentials shared by relational and HTTP stores.

Keep legacy reads, encryption key decoding and owner AAD stable. This module
does not depend on SQL or the transport's optional Task field encryption.
"""

import base64
import binascii
import hashlib
import hmac
import secrets

from argon2 import extract_parameters
from argon2.exceptions import InvalidHashError
from argon2.low_level import Type
from cryptography.exceptions import InvalidTag
from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.hazmat.primitives.kdf.hkdf import HKDF

from openviking_cli.exceptions import InvalidArgumentError

DIGEST_CREDENTIAL_PREFIX = "sha256:v1:"
HMAC_CREDENTIAL_PREFIX = "hmac-sha256:v1:"
ENCRYPTED_CREDENTIAL_PREFIX = "aesgcm:v1:"


def credential_digest(api_key: str) -> str:
    """Legacy digest, also the input to the keyed lookup digest."""
    return hashlib.sha256(api_key.encode()).hexdigest()


def legacy_credential_lookup(account_id: str, user_id: str) -> str:
    """Locate one legacy credential by owner; this digest never authenticates it."""
    return hashlib.sha256(
        f"openviking:legacy-account-credential:v1\0{account_id}\0{user_id}".encode()
    ).hexdigest()


def validate_legacy_argon2(material: str) -> None:
    """Accept File Argon2id material within a bounded verification budget."""
    try:
        if len(material) > 512:
            raise ValueError
        parameters = extract_parameters(material)
        salt, digest = (
            base64.b64decode(value + "=" * (-len(value) % 4), validate=True)
            for value in material.split("$")[-2:]
        )
        if (
            parameters.type != Type.ID
            or parameters.version != 19
            or not 1 <= parameters.time_cost <= 3
            or not 1 <= parameters.parallelism <= 4
            or not 8 * parameters.parallelism <= parameters.memory_cost <= 65536
            or not 8 <= len(salt) <= 64
            or not 16 <= len(digest) <= 64
        ):
            raise ValueError
    except (InvalidHashError, ValueError, UnicodeError):
        raise InvalidArgumentError("Invalid or unsupported legacy Argon2 credential") from None


class AccountCredentialCodec:
    def __init__(
        self,
        storage: object = "hash",
        encryption_key: object = None,
        *,
        lookup_key: object = None,
        provider_name: str = "account",
    ) -> None:
        if storage not in {"hash", "encrypted"}:
            raise InvalidArgumentError("credential_storage must be 'hash' or 'encrypted'")
        self._storage = storage
        self._cipher = self.new_cipher(encryption_key)
        key = (
            self.decode_key(lookup_key, "credential_lookup_key")
            if lookup_key is not None
            else (self.decode_key(encryption_key) if encryption_key is not None else None)
        )
        self._lookup_key = (
            HKDF(
                algorithm=hashes.SHA256(),
                length=32,
                salt=None,
                info=b"openviking:account-credential-lookup:v1",
            ).derive(key)
            if key is not None
            else None
        )
        if storage == "encrypted" and self._cipher is None:
            raise InvalidArgumentError(
                f"encrypted {provider_name} credential storage requires credential_encryption_key"
            )

    @staticmethod
    def decode_key(value: object, name: str = "credential_encryption_key") -> bytes:
        if not isinstance(value, str):
            raise InvalidArgumentError(f"{name} must be base64-encoded")
        try:
            key = base64.b64decode(value.encode(), altchars=b"-_", validate=True)
        except (binascii.Error, ValueError, UnicodeError) as exc:
            raise InvalidArgumentError(f"{name} must be base64-encoded") from exc
        if len(key) != 32:
            raise InvalidArgumentError(f"{name} must decode to exactly 32 bytes")
        return key

    @classmethod
    def new_cipher(cls, encryption_key: object) -> AESGCM | None:
        return AESGCM(cls.decode_key(encryption_key)) if encryption_key is not None else None

    def lookup_from_legacy_digest(self, digest: str) -> str:
        """Allow migration from a stored SHA256 without recovering the API key."""
        if self._lookup_key is None:
            return digest
        return hmac.new(self._lookup_key, bytes.fromhex(digest), hashlib.sha256).hexdigest()

    def lookup_digest(self, api_key: str) -> str:
        return self.lookup_from_legacy_digest(credential_digest(api_key))

    def lookup_candidates(self, api_key: str) -> tuple[str, ...]:
        legacy = credential_digest(api_key)
        return (self.lookup_from_legacy_digest(legacy), legacy) if self._lookup_key else (legacy,)

    @staticmethod
    def associated_data(account_id: str, user_id: str) -> bytes:
        return f"{account_id}\0{user_id}".encode()

    def encode(self, account_id: str, user_id: str, api_key: str) -> str:
        digest = self.lookup_digest(api_key)
        if self._storage == "hash":
            prefix = (
                HMAC_CREDENTIAL_PREFIX if self._lookup_key is not None else DIGEST_CREDENTIAL_PREFIX
            )
            return prefix + digest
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
        if material.startswith(HMAC_CREDENTIAL_PREFIX):
            return self._lookup_key is not None and hmac.compare_digest(
                material, HMAC_CREDENTIAL_PREFIX + self.lookup_digest(api_key)
            )
        if material.startswith(DIGEST_CREDENTIAL_PREFIX):
            return hmac.compare_digest(
                material, DIGEST_CREDENTIAL_PREFIX + credential_digest(api_key)
            )
        plaintext = self.decrypt(account_id, user_id, material)
        return plaintext is not None and hmac.compare_digest(plaintext.encode(), api_key.encode())

    @staticmethod
    def fingerprint(material: str) -> str:
        """Hash the persisted material without decoding or re-encrypting it."""
        return hashlib.sha256(material.encode()).hexdigest()
