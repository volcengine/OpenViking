import { createChatId } from './chat-id.js';
import { asBotError } from './errors.js';

const storeName = 'leases';
const leaseDuration = 5 * 60_000;
type ClaimAttempt = (write: () => boolean) => Promise<boolean>;

interface Lease {
  owner: string;
  expiresAt: number;
}

function openLockDatabase() {
  return new Promise<IDBDatabase>((resolve, reject) => {
    const request = window.indexedDB.open('openviking-memory-commit', 1);
    request.onupgradeneeded = () => request.result.createObjectStore(storeName);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () =>
      reject(
        request.error ?? new Error('Could not open the memory commit lock'),
      );
  });
}

function updateLease(
  database: IDBDatabase,
  name: string,
  owner: string,
  update: 'acquire' | 'release' | (() => boolean) = 'acquire',
) {
  return new Promise<boolean>((resolve, reject) => {
    const transaction = database.transaction(storeName, 'readwrite');
    const store = transaction.objectStore(storeName);
    const request = store.get(name);
    let claimed = false;
    request.onsuccess = () => {
      const lease = request.result as Lease | undefined;
      const now = Date.now();
      if (typeof update === 'function') {
        // The IndexedDB write transaction prevents a lease transfer while the
        // current owner durably records that it may issue the POST.
        claimed = lease?.owner === owner && lease.expiresAt > now && update();
      } else if (update === 'release') {
        if (lease?.owner === owner) {
          store.delete(name);
        }
      } else if (!lease || lease.owner === owner || lease.expiresAt <= now) {
        store.put({ owner, expiresAt: now + leaseDuration }, name);
        claimed = true;
      }
    };
    transaction.oncomplete = () => resolve(claimed);
    transaction.onabort = () =>
      reject(
        transaction.error ??
          new Error('The memory commit lock transaction was aborted'),
      );
  });
}

function waitForLease(signal: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    const finish = () => {
      window.clearTimeout(timer);
      signal.removeEventListener('abort', finish);
      if (signal.aborted) {
        reject(asBotError(signal.reason));
      } else {
        resolve();
      }
    };
    const timer = window.setTimeout(finish, 250);
    signal.addEventListener('abort', finish, { once: true });
    if (signal.aborted) {
      finish();
    }
  });
}

async function runWithLease<T>(
  name: string,
  signal: AbortSignal,
  run: (claim: ClaimAttempt) => Promise<T>,
) {
  const database = await openLockDatabase();
  const owner = createChatId();
  let acquired = false;
  let renewal: number | undefined;
  try {
    while (!acquired) {
      signal.throwIfAborted();
      acquired = await updateLease(database, name, owner);
      if (!acquired) {
        await waitForLease(signal);
      }
    }
    signal.throwIfAborted();
    renewal = window.setInterval(() => {
      void updateLease(database, name, owner).catch(() => undefined);
    }, leaseDuration / 5);
    return await run((write) => updateLease(database, name, owner, write));
  } finally {
    window.clearInterval(renewal);
    if (acquired) {
      await updateLease(database, name, owner, 'release').catch(
        () => undefined,
      );
    }
    database.close();
  }
}

export async function runWithMemoryCommitLock<T>(
  name: string,
  signal: AbortSignal,
  run: (claim: ClaimAttempt) => Promise<T>,
): Promise<T> {
  if (window.navigator.locks) {
    return window.navigator.locks.request(name, { signal }, () =>
      run((write) => Promise.resolve(write())),
    );
  }
  if (window.indexedDB) {
    return runWithLease(name, signal, run);
  }
  throw new DOMException(
    'Cross-tab coordination is unavailable',
    'NotSupportedError',
  );
}
