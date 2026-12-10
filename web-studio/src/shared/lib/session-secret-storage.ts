import { gcm } from '@noble/ciphers/aes'
import { bytesToUtf8, utf8ToBytes } from '@noble/ciphers/utils'
import { randomBytes } from '@noble/ciphers/webcrypto'

const FORMAT = 'ov-session-aes-gcm-v1'
const KEY_BYTES = 32
const IV_BYTES = 12

type EncryptedSessionEnvelope = {
  format: typeof FORMAT
  iv: string
  ciphertext: string
}

let sessionKey: Uint8Array | undefined

function isBrowser(): boolean {
  return typeof window !== 'undefined'
}

function getSessionKey(): Uint8Array {
  sessionKey ??= randomBytes(KEY_BYTES)
  return sessionKey
}

function encodeBase64(bytes: Uint8Array): string {
  return btoa(Array.from(bytes, (byte) => String.fromCharCode(byte)).join(''))
}

function decodeBase64(value: string): Uint8Array {
  return Uint8Array.from(atob(value), (character) => character.charCodeAt(0))
}

function parseEnvelope(raw: string): EncryptedSessionEnvelope | null {
  try {
    const parsed: unknown = JSON.parse(raw)
    if (
      parsed &&
      typeof parsed === 'object' &&
      'format' in parsed &&
      parsed.format === FORMAT &&
      'iv' in parsed &&
      typeof parsed.iv === 'string' &&
      'ciphertext' in parsed &&
      typeof parsed.ciphertext === 'string'
    ) {
      return parsed as EncryptedSessionEnvelope
    }
    return null
  } catch {
    return null
  }
}

export function writeSessionSecret(key: string, value: string): void {
  if (!key || !isBrowser()) {
    return
  }

  try {
    if (!value) {
      window.sessionStorage.removeItem(key)
      return
    }
    const iv = randomBytes(IV_BYTES)
    const cipher = gcm(getSessionKey(), iv, utf8ToBytes(key))
    const ciphertext = cipher.encrypt(utf8ToBytes(value))
    const envelope: EncryptedSessionEnvelope = {
      format: FORMAT,
      iv: encodeBase64(iv),
      ciphertext: encodeBase64(ciphertext),
    }
    window.sessionStorage.setItem(key, JSON.stringify(envelope))
  } catch {
    // Ignore storage errors in restricted environments.
  }
}

export function readSessionSecret(key: string): string {
  if (!key || !isBrowser()) {
    return ''
  }

  try {
    const raw = window.sessionStorage.getItem(key)
    if (!raw) {
      return ''
    }
    const envelope = parseEnvelope(raw)
    if (!envelope) {
      // Migrate any legacy plaintext entry in place.
      writeSessionSecret(key, raw)
      return raw
    }
    const cipher = gcm(
      getSessionKey(),
      decodeBase64(envelope.iv),
      utf8ToBytes(key),
    )
    return bytesToUtf8(cipher.decrypt(decodeBase64(envelope.ciphertext)))
  } catch {
    try {
      window.sessionStorage.removeItem(key)
    } catch {
      // Ignore storage cleanup errors.
    }
    return ''
  }
}

export function removeSessionSecret(key: string): void {
  if (!key || !isBrowser()) {
    return
  }

  try {
    window.sessionStorage.removeItem(key)
  } catch {
    // Ignore storage errors in restricted environments.
  }
}
