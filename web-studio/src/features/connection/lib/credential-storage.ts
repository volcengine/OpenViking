/* eslint-disable studio-i18n/no-literal-message -- Internal failures are mapped to localized startup/save messages at the UI boundary. */
/**
 * Automatic encryption at rest, not an XSS/extension security boundary.
 * The non-exportable key lives in IndexedDB; plaintext only lives in memory.
 * Same-origin code can still ask Web Crypto to decrypt with that key.
 */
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
/** Another window already stores this slot encrypted; a plaintext save would replace it. */
class CredentialPlaintextDowngrade extends Error {}

export type CredentialStorageFailure = 'quota' | 'storage' | 'encrypted'

function isQuotaExceeded(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false
  const { name, code } = error as { name?: unknown; code?: unknown }
  return (
    name === 'QuotaExceededError' ||
    name === 'NS_ERROR_DOM_QUOTA_REACHED' ||
    code === 22 ||
    code === 1014
  )
}

function failureReason(error: unknown): CredentialStorageFailure {
  if (error instanceof CredentialPlaintextDowngrade) return 'encrypted'
  return isQuotaExceeded(error) ? 'quota' : 'storage'
}

/** Notifies main.tsx so it can pick the matching localized message. */
function reportStorageFailure(
  error: unknown,
  onError: (failure: CredentialStorageFailure) => void,
): void {
  onError(failureReason(error))
}

/**
 * A slot saved as a whole snapshot (the profile catalogue) would replace what
 * another Studio window saved after this window loaded. A merger unions the
 * newest stored record into the incoming one inside the write queue, so it also
 * covers retries.
 */
export type SlotMerger = (stored: string | null, incoming: string) => string

/** Runs after the merged record reached storage, never on a failed write. */
export type SlotPersistence = () => void

function dispatchStorageFailure(failure: CredentialStorageFailure): void {
  window.dispatchEvent(
    new CustomEvent('ov-credential-storage-error', {
      detail: { reason: failure },
    }),
  )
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
  private failures = new Map<Slot, unknown>()
  /** Whole-slot saves merge into the newest record instead of replacing it. */
  private mergers = new Map<Slot, SlotMerger>()
  /** Runs once a write actually reached storage, so the caller can settle it. */
  private persistedHooks = new Map<Slot, SlotPersistence>()

  constructor(
    private readonly storage: Pick<Storage, 'getItem' | 'setItem'>,
    private readonly getKey = browserKey,
    private readonly onError: (
      failure: CredentialStorageFailure,
    ) => void = () => {},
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
      entries.map(async ([slot, raw]) => {
        if (!raw) return [slot, null] as const
        if (!isEncrypted(raw)) return [slot, raw] as const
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
        return [slot, new TextDecoder().decode(bytes)] as const
      }),
    )
    // Decrypt everything before migrating anything. Corruption must not erase profiles.
    for (const [slot, raw] of decoded)
      if (raw !== null) this.values.set(slot, raw)
    for (const [slot, raw] of entries)
      if (raw && !isEncrypted(raw))
        this.storage.setItem(slot, await this.encrypt(slot, raw))
  }

  read(slot: Slot): string | null {
    if (!this.key) throw new Error('Credential storage not initialized')
    return this.values.get(slot) ?? null
  }

  write(
    slot: Slot,
    value: string,
    merge?: SlotMerger,
    persisted?: SlotPersistence,
  ): void {
    if (!this.key) throw new Error('Credential storage not initialized')
    if (merge) this.mergers.set(slot, merge)
    else this.mergers.delete(slot)
    if (persisted) this.persistedHooks.set(slot, persisted)
    else this.persistedHooks.delete(slot)
    this.values.set(slot, value)
    // Serialize writes, including rapid User switches, so old ciphertext cannot win.
    this.pending = this.pending
      .catch(() => {})
      .then(async () => {
        // The merger belongs to this write, not to whatever the slot holds next.
        await this.encryptAndStore(slot, value, merge, persisted)
        this.failures.delete(slot)
      })
    void this.pending.catch((error: unknown) => {
      this.failures.set(slot, error)
      reportStorageFailure(error, this.onError)
    })
  }

  /** Re-saves the slots a previous write could not persist. */
  async retry(): Promise<void> {
    const failed = [...this.failures.keys()]
    if (!failed.length) return
    this.pending = this.pending
      .catch(() => {})
      .then(async () => {
        for (const slot of failed) {
          const value = this.values.get(slot)
          if (value === undefined) {
            this.failures.delete(slot)
            continue
          }
          try {
            await this.encryptAndStore(
              slot,
              value,
              this.mergers.get(slot),
              this.persistedHooks.get(slot),
            )
            this.failures.delete(slot)
          } catch (error) {
            this.failures.set(slot, error)
          }
        }
      })
    await this.pending
    if (this.failures.size) throw this.failures.values().next().value
  }

  async flush(): Promise<void> {
    let pending
    do {
      pending = this.pending
      await pending
    } while (pending !== this.pending)
    if (this.failures.size) throw this.failures.values().next().value
  }

  /** The newest stored value, so a whole-slot write can merge into it. */
  private async readStored(slot: Slot): Promise<string | null> {
    const raw = this.storage.getItem(slot)
    if (!raw) return null
    if (!isEncrypted(raw)) return raw
    try {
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
    } catch {
      // Unreadable ciphertext is replaced on this write; merging would fail.
      return null
    }
  }

  private async encryptAndStore(
    slot: Slot,
    value: string,
    merge?: SlotMerger,
    persisted?: SlotPersistence,
  ) {
    const next = merge ? merge(await this.readStored(slot), value) : value
    this.storage.setItem(slot, await this.encrypt(slot, next))
    persisted?.()
  }

  private async encrypt(slot: Slot, value: string): Promise<string> {
    const iv = crypto.getRandomValues(new Uint8Array(12))
    const ciphertext = await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv, additionalData: new TextEncoder().encode(slot) },
      this.key!,
      new TextEncoder().encode(value),
    )
    return JSON.stringify({
      format: FORMAT,
      iv: encode(iv),
      ciphertext: encode(new Uint8Array(ciphertext)),
    })
  }
}

class SessionCredentialStorage {
  protected readonly mergers = new Map<Slot, SlotMerger>()
  protected readonly persistedHooks = new Map<Slot, SlotPersistence>()
  constructor(protected readonly values = new Map<Slot, string>()) {}
  async initialize() {}
  read(slot: Slot): string | null {
    return this.values.get(slot) ?? null
  }
  write(
    slot: Slot,
    value: string,
    merge?: SlotMerger,
    persisted?: SlotPersistence,
  ) {
    if (merge) this.mergers.set(slot, merge)
    else this.mergers.delete(slot)
    this.values.set(slot, value)
    // Memory-only storage cannot be retried, so the write counts as landed.
    persisted?.()
  }
  async retry() {}
  async flush() {}
}

/** Preserve pre-encryption persistence on HTTP origins, with an explicit notice. */
class PlaintextCredentialStorage extends SessionCredentialStorage {
  private failures = new Map<Slot, unknown>()

  constructor(
    private readonly disk: Storage,
    values: Map<Slot, string>,
  ) {
    super(values)
  }

  override write(
    slot: Slot,
    value: string,
    merge?: SlotMerger,
    persisted?: SlotPersistence,
  ) {
    // The disk write below decides whether the save landed, so this stays out of
    // the memory-only base that would call `persisted` right away.
    if (merge) this.mergers.set(slot, merge)
    else this.mergers.delete(slot)
    if (persisted) this.persistedHooks.set(slot, persisted)
    else this.persistedHooks.delete(slot)
    this.values.set(slot, value)
    try {
      this.persist(slot, value, merge)
      this.failures.delete(slot)
      persisted?.()
    } catch (error) {
      this.failures.set(slot, error)
      reportStorageFailure(error, dispatchStorageFailure)
      throw error
    }
  }

  private persist(slot: Slot, value: string, merge?: SlotMerger) {
    const stored = this.disk.getItem(slot)
    // A window that already saved ciphertext keeps it: writing plaintext here
    // would downgrade the record this origin stores.
    if (stored && isEncrypted(stored))
      throw new CredentialPlaintextDowngrade(
        'Encrypted credentials already stored for this slot',
      )
    this.disk.setItem(slot, merge ? merge(stored, value) : value)
  }

  override async retry() {
    for (const slot of [...this.failures.keys()]) {
      const value = this.read(slot)
      if (value === null) {
        this.failures.delete(slot)
        continue
      }
      try {
        this.persist(slot, value, this.mergers.get(slot))
        this.failures.delete(slot)
        this.persistedHooks.get(slot)?.()
      } catch (error) {
        this.failures.set(slot, error)
      }
    }
    if (this.failures.size) throw this.failures.values().next().value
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
          dispatchStorageFailure,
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
  persisted?: SlotPersistence,
): void {
  storage!.write(slot, value, merge, persisted)
}
export function flushCredentialStorage(): Promise<void> {
  return storage!.flush()
}
/** Re-saves credentials a failed write left unsaved, for the toast action. */
export function retryCredentialStorage(): Promise<void> {
  return storage!.retry().catch((error: unknown) => {
    dispatchStorageFailure(failureReason(error))
  })
}
