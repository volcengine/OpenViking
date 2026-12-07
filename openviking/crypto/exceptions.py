"""
Encryption module exception definitions.
"""


class EncryptionError(Exception):
    """Base class for encryption-related errors."""

    pass


class InvalidMagicError(EncryptionError):
    """Invalid magic number error."""

    pass


class CorruptedCiphertextError(EncryptionError):
    """Corrupted ciphertext error."""

    pass


class AuthenticationFailedError(EncryptionError):
    """Authentication tag verification failed error."""

    pass


class KeyMismatchError(EncryptionError):
    """Key mismatch error."""

    pass


class ConfigError(EncryptionError):
    """Configuration error."""

    pass
