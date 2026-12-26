/* eslint-disable studio-i18n/no-literal-message -- Internal failures are mapped to localized startup/save messages at the UI boundary. */
/**
 * Automatic encryption at rest, not an XSS/extension security boundary.
 * The non-exportable key lives in IndexedDB; plaintext only lives in memory.
 * Same-origin code can still ask Web Crypto to decrypt with that key.
 */
import { SlotUpdates } from '#/features/connection/lib/slot-updates'

export const CREDENTIAL_SLOTS = [
  'ov_console_connection',
  'ov_console_connection_profiles',
] as const
type Slot = (typeof CREDENTIAL_SLOTS)[number]
const FORMAT = 'ov-credentials-aes-gcm-v1'
const DATABASE = 'ov-studio-credentials'
const KEY_STORE = 'keys'

class CredentialStorageUnavailable extends Error {}
class CredentialKeyMissing extends Error {}
class CredentialStorageConflict extends Error {}

function reportStorageError(error: unknown) {
  window.dispatchEvent(
    new CustomEvent('ov-credential-storage-error', {
      detail:
        error instanceof CredentialStorageConflict ? 'conflict' : 'unavailable',
    }),
  )
}
function reportStorageRecovery() {
  window.dispatchEvent(new Event('ov-credential-storage-saved'))
}

/** Merges an incoming whole-slot snapshot into the newest stored record. */
export type SlotMerger = {
  (stored: string | null, incoming: string): string
  // Only idempotent edits of the stored record opt in to retry.
  retryState?: 'new' | 'pending' | 'saved'
}

function encode(bytes: Uint8Array): string {
  return btoa(Array.from(bytes, (byte) => String.fromCharCode(byte)).join(''))
}
function decode(value: string): Uint8Array<ArrayBuffer> {
  return Uint8Array.from(atob(value), (character) => character.charCodeAt(0))
}
function isEncrypted(raw: string): boolean {
  try {
    return JSON.parse(raw)?.format === FORMAT
  } catch {
    return false
  }
}

/** An atomic read/create transaction makes concurrent first tabs share one key. */
async function browserKey(create: boolean): Promise<CryptoKey> {
  try {
    return await loadBrowserKey(create)
  } catch (error) {
    if (error instanceof CredentialKeyMissing) throw error
    throw new CredentialStorageUnavailable(
      'Credential key storage unavailable',
      { cause: error },
    )
  }
}

async function loadBrowserKey(create: boolean): Promise<CryptoKey> {
  if (
    typeof crypto === 'undefined' ||
    typeof crypto.subtle === 'undefined' ||
    typeof indexedDB === 'undefined'
  )
    throw new Error('Encrypted credential storage unavailable')
  const candidate = create
    ? await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, [
        'encrypt',
        'decrypt',
      ])
    : undefined
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(DATABASE, 1)
    request.onupgradeneeded = () => request.result.createObjectStore(KEY_STORE)
    request.onsuccess = () => resolve(request.result)
    request.onerror = () =>
      reject(new Error('Credential key storage unavailable'))
    request.onblocked = () =>
      reject(new Error('Credential key storage blocked'))
  })
  try {
    return await new Promise<CryptoKey>((resolve, reject) => {
      const transaction = db.transaction(KEY_STORE, 'readwrite')
      const store = transaction.objectStore(KEY_STORE)
      let key: CryptoKey | undefined
      let missing = false
      const request = store.get('encryption-key')
      request.onsuccess = () => {
        key = request.result ?? candidate
        if (!key) {
          missing = true
          transaction.abort()
          return
        }
        if (!request.result) store.add(key, 'encryption-key')
      }
      transaction.oncomplete = () => resolve(key!)
      transaction.onabort = transaction.onerror = () =>
        reject(
          missing
            ? new CredentialKeyMissing('Credential key missing')
            : new Error('Credential key unavailable'),
        )
    })
  } finally {
    db.close()
  }
}

export class CredentialStorage {
  private key?: CryptoKey
  private values = new Map<Slot, string>()
  private pending: Promise<void> = Promise.resolve()
  private initialization?: Promise<void>
  private updates = new SlotUpdates()
  private failures = new Map<Slot, unknown>()

  constructor(
    private readonly storage: Pick<Storage, 'getItem' | 'setItem'>,
    private readonly getKey = browserKey,
    private readonly onError: (error: unknown) => void = () => {},
    private readonly onRecovery: () => void = () => {},
  ) {}

  initialize(): Promise<void> {
    this.initialization ??= this.load()
    return this.initialization
  }

  private async load() {
    const entries = CREDENTIAL_SLOTS.map(
      (slot) => [slot, this.storage.getItem(slot)] as const,
    )
    // Never replace a lost key when ciphertext exists: preserve data for recovery.
    this.key = await this.getKey(
      !entries.some(([, raw]) => raw && isEncrypted(raw)),
    )
    const decoded = await Promise.all(
      entries.map(
        async ([slot, raw]) => [slot, await this.decrypt(slot, raw)] as const,
      ),
    )
    // Decrypt everything before migrating anything. Corruption must not erase profiles.
    for (const [slot, raw] of decoded)
      if (raw !== null) this.values.set(slot, raw)
    for (const [slot, raw] of entries)
      if (raw && !isEncrypted(raw)) {
        const migrated = await this.encryptAndStore(
          slot,
          raw,
          (stored, incoming) => stored ?? incoming,
        )
        this.values.set(slot, migrated)
      }
  }

  read(slot: Slot): string | null {
    if (!this.key) throw new Error('Credential storage not initialized')
    return this.values.get(slot) ?? null
  }

  write(slot: Slot, value: string, merge?: SlotMerger): void {
    if (!this.key) throw new Error('Credential storage not initialized')
    if (merge?.retryState !== 'pending') this.values.set(slot, value)
    // Serialize writes, including rapid User switches, so old ciphertext cannot win.
    this.pending = this.pending
      .catch(() => {})
      .then(async () => {
        // A queued save may have satisfied the retry in the meantime.
        if (merge?.retryState === 'saved') return
        const apply = this.updates.prepare(slot, merge)
        const saved = await this.encryptAndStore(slot, value, apply)
        this.updates.saved(slot)
        if (this.values.get(slot) === value) this.values.set(slot, saved)
        const recovered = this.failures.delete(slot)
        if (recovered && this.failures.size === 0) this.onRecovery()
      })
    void this.pending.catch((error: unknown) => {
      this.failures.set(slot, error)
      this.onError(error)
    })
  }

  async flush(): Promise<void> {
    let pending
    do {
      pending = this.pending
      await pending
    } while (pending !== this.pending)
    if (this.failures.size) throw this.failures.values().next().value
  }

  private async decrypt(
    slot: Slot,
    raw: string | null,
  ): Promise<string | null> {
    if (!raw) return null
    if (!isEncrypted(raw)) return raw
    const envelope = JSON.parse(raw)
    const bytes = await crypto.subtle.decrypt(
      {
        name: 'AES-GCM',
        iv: decode(envelope.iv),
        additionalData: new TextEncoder().encode(slot),
      },
      this.key!,
      decode(envelope.ciphertext),
    )
    return new TextDecoder().decode(bytes)
  }

  private async encryptAndStore(slot: Slot, value: string, merge?: SlotMerger) {
    const encoder = new TextEncoder()
    const additionalData = encoder.encode(slot)
    for (;;) {
      const raw = merge ? this.storage.getItem(slot) : null
      const stored = merge ? await this.decrypt(slot, raw) : null
      const next = merge ? merge(stored, value) : value
      if (raw && isEncrypted(raw) && stored === next) {
        if (this.storage.getItem(slot) === raw) return next
        continue
      }
      const iv = crypto.getRandomValues(new Uint8Array(12))
      const ciphertext = await crypto.subtle.encrypt(
        { name: 'AES-GCM', iv, additionalData },
        this.key!,
        encoder.encode(next),
      )
      // Another window may have saved while Web Crypto was running.
      if (merge && this.storage.getItem(slot) !== raw) continue
      this.storage.setItem(
        slot,
        JSON.stringify({
          format: FORMAT,
          iv: encode(iv),
          ciphertext: encode(new Uint8Array(ciphertext)),
        }),
      )
      return next
    }
  }
}

class SessionCredentialStorage {
  constructor(protected readonly values = new Map<Slot, string>()) {}
  async initialize() {}
  read(slot: Slot): string | null {
    return this.values.get(slot) ?? null
  }
  write(slot: Slot, value: string, _merge?: SlotMerger) {
    this.values.set(slot, value)
  }
  async flush() {}
}

/** Preserve pre-encryption persistence on HTTP origins, with an explicit notice. */
class PlaintextCredentialStorage extends SessionCredentialStorage {
  private updates = new SlotUpdates()
  private failures = new Map<Slot, unknown>()

  constructor(
    private readonly disk: Storage,
    values: Map<Slot, string>,
  ) {
    super(values)
  }

  override write(slot: Slot, value: string, merge?: SlotMerger) {
    try {
      merge = this.updates.prepare(slot, merge)
      const stored = this.disk.getItem(slot)
      // Never downgrade a slot another window already stored encrypted.
      if (stored && isEncrypted(stored))
        throw new CredentialStorageConflict(
          'Encrypted credentials already stored for this slot',
        )
      const next = merge ? merge(stored, value) : value
      this.disk.setItem(slot, next)
      this.updates.saved(slot)
      super.write(slot, next)
      const recovered = this.failures.delete(slot)
      if (recovered && this.failures.size === 0) reportStorageRecovery()
    } catch (error) {
      this.failures.set(slot, error)
      reportStorageError(error)
      throw error
    }
  }

  override async flush() {
    if (this.failures.size) throw this.failures.values().next().value
  }
}

function unencryptedStorage(): SessionCredentialStorage {
  try {
    const disk = window.localStorage
    const entries = CREDENTIAL_SLOTS.map(
      (slot) => [slot, disk.getItem(slot)] as const,
    )
    const values = new Map<Slot, string>()
    for (const [slot, raw] of entries)
      if (raw && !isEncrypted(raw)) values.set(slot, raw)
    // Without the key, never overwrite ciphertext in either slot. Readable
    // legacy records can still restore the current workspace in page memory.
    if (entries.some(([, raw]) => raw && isEncrypted(raw)))
      return new SessionCredentialStorage(values)
    return new PlaintextCredentialStorage(disk, values)
  } catch {
    return new SessionCredentialStorage()
  }
}

let storage: CredentialStorage | SessionCredentialStorage | undefined
export function credentialStorageMode():
  | 'persistent'
  | 'plaintext'
  | 'session' {
  if (storage instanceof PlaintextCredentialStorage) return 'plaintext'
  return storage instanceof SessionCredentialStorage ? 'session' : 'persistent'
}
export async function initializeCredentialStorage(): Promise<void> {
  storage ??=
    typeof crypto === 'undefined' ||
    typeof crypto.subtle === 'undefined' ||
    typeof indexedDB === 'undefined'
      ? unencryptedStorage()
      : new CredentialStorage(
          window.localStorage,
          browserKey,
          reportStorageError,
          reportStorageRecovery,
        )
  try {
    await storage.initialize()
  } catch (error) {
    if (!(error instanceof CredentialStorageUnavailable)) throw error
    storage = unencryptedStorage()
    await storage.initialize()
  }
  // The runtime SDK does not persist its key; remove the obsolete plaintext mirror.
  window.sessionStorage.removeItem('ov_console_api_key')
}
export function readCredentialStorage(slot: Slot): string | null {
  return storage!.read(slot)
}
export function writeCredentialStorage(
  slot: Slot,
  value: string,
  merge?: SlotMerger,
): void {
  storage!.write(slot, value, merge)
}
export function flushCredentialStorage(): Promise<void> {
  return storage!.flush()
}
