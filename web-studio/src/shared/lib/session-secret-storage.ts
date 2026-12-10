import { gcm } from '@noble/ciphers/aes'
import { bytesToUtf8, utf8ToBytes } from '@noble/ciphers/utils'
import { randomBytes } from '@noble/ciphers/webcrypto'

const FORMAT = 'ov-session-aes-gcm-v1'
const DATABASE = 'ov-studio-session-secrets'
const KEY_STORE = 'keys'
const KEY_ID = 'session-secret-key'
const KEY_BYTES = 32
const IV_BYTES = 12
const GLOBAL_STATE_KEY = '__OPENVIKING_STUDIO_SESSION_SECRET_STATE__'

type EncryptedSessionEnvelope = {
  format: typeof FORMAT
  iv: string
  ciphertext: string
}

type SessionSecretState = {
  key?: Uint8Array
  initialization?: Promise<void>
}

const sharedGlobal = globalThis as typeof globalThis & {
  [GLOBAL_STATE_KEY]?: SessionSecretState
}

function getState(): SessionSecretState {
  sharedGlobal[GLOBAL_STATE_KEY] ??= {}
  return sharedGlobal[GLOBAL_STATE_KEY]
}

function isBrowser(): boolean {
  return typeof window !== 'undefined'
}

function toKeyBytes(value: unknown): Uint8Array | null {
  if (value instanceof Uint8Array && value.byteLength === KEY_BYTES) {
    return new Uint8Array(value)
  }
  if (value instanceof ArrayBuffer && value.byteLength === KEY_BYTES) {
    return new Uint8Array(value)
  }
  if (ArrayBuffer.isView(value) && value.byteLength === KEY_BYTES) {
    return new Uint8Array(
      value.buffer,
      value.byteOffset,
      value.byteLength,
    ).slice()
  }
  return null
}

async function loadOrCreateIndexedDbKey(
  idb: IDBFactory,
  fallbackKey?: Uint8Array,
): Promise<Uint8Array | null> {
  const db = await new Promise<IDBDatabase | null>((resolve) => {
    try {
      const request = idb.open(DATABASE, 1)
      request.onupgradeneeded = () => {
        if (!request.result.objectStoreNames.contains(KEY_STORE)) {
          request.result.createObjectStore(KEY_STORE)
        }
      }
      request.onsuccess = () => resolve(request.result)
      request.onerror = () => resolve(null)
      request.onblocked = () => resolve(null)
    } catch {
      resolve(null)
    }
  })
  if (!db) {
    return null
  }

  try {
    return await new Promise<Uint8Array | null>((resolve) => {
      try {
        const transaction = db.transaction(KEY_STORE, 'readwrite')
        const store = transaction.objectStore(KEY_STORE)
        let resolvedKey: Uint8Array | null = null
        const request = store.get(KEY_ID)
        request.onsuccess = () => {
          const existing = toKeyBytes(request.result)
          if (existing) {
            resolvedKey = existing
            return
          }
          const created = fallbackKey
            ? new Uint8Array(fallbackKey)
            : randomBytes(KEY_BYTES)
          resolvedKey = created
          if (request.result === undefined) {
            store.add(created, KEY_ID)
          } else {
            store.put(created, KEY_ID)
          }
        }
        transaction.oncomplete = () => resolve(resolvedKey)
        transaction.onabort = () => resolve(null)
        transaction.onerror = () => resolve(null)
      } catch {
        resolve(null)
      }
    })
  } finally {
    db.close()
  }
}

function getSessionKey(): Uint8Array {
  const state = getState()
  state.key ??= randomBytes(KEY_BYTES)
  return state.key
}

/**
 * Hydrate the per-origin AES-256-GCM key from IndexedDB so encrypted
 * sessionStorage entries survive same-tab page refreshes while still clearing
 * automatically when the tab closes. Falls back to an in-memory key when
 * IndexedDB is unavailable or denied.
 */
export function initializeSessionSecretStorage(
  idb: IDBFactory | undefined = typeof indexedDB !== 'undefined'
    ? indexedDB
    : undefined,
): Promise<void> {
  const state = getState()
  state.initialization ??= (async () => {
    if (!idb) {
      getSessionKey()
      return
    }
    const persisted = await loadOrCreateIndexedDbKey(idb, state.key)
    state.key = persisted ?? state.key ?? randomBytes(KEY_BYTES)
  })()
  return state.initialization
}

export function resetSessionSecretStorageForTests(): void {
  delete sharedGlobal[GLOBAL_STATE_KEY]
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
