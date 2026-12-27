const MODEL_CACHE_DB = 'ov-ui-icons-model-files';
const FILE_STORE = 'files';

interface StoredResponse {
  status: number;
  headers: [string, string][];
  buffer: ArrayBuffer;
}

let dbPromise: Promise<IDBDatabase | null> | null = null;

function openModelCacheDb(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === 'undefined') return Promise.resolve(null);
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve) => {
    try {
      const request = indexedDB.open(MODEL_CACHE_DB, 1);
      request.onupgradeneeded = () => {
        if (!request.result.objectStoreNames.contains(FILE_STORE)) {
          request.result.createObjectStore(FILE_STORE);
        }
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
  return dbPromise;
}

function normalizeCacheKey(request: string | URL | Request): string {
  const raw =
    typeof request === 'string'
      ? request
      : request instanceof URL
        ? request.href
        : request.url;
  try {
    const parsed = new URL(raw);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return parsed.pathname;
    }
  } catch {
    // Non-URL key (e.g. relative local path), keep as-is.
  }
  return raw;
}

export function createIndexedDbModelCache() {
  return {
    async match(
      request: string | URL | Request,
    ): Promise<Response | undefined> {
      const db = await openModelCacheDb();
      if (!db) return undefined;
      const key = normalizeCacheKey(request);
      return new Promise((resolve) => {
        try {
          const tx = db.transaction(FILE_STORE, 'readonly');
          const req = tx.objectStore(FILE_STORE).get(key);
          req.onsuccess = () => {
            const stored = req.result as StoredResponse | undefined;
            if (!stored?.buffer) {
              resolve(undefined);
              return;
            }
            resolve(
              new Response(stored.buffer, {
                status: stored.status,
                headers: stored.headers,
              }),
            );
          };
          req.onerror = () => resolve(undefined);
        } catch {
          resolve(undefined);
        }
      });
    },
    async put(
      request: string | URL | Request,
      response: Response,
    ): Promise<void> {
      const db = await openModelCacheDb();
      if (!db) return;
      const key = normalizeCacheKey(request);
      const buffer = await response.clone().arrayBuffer();
      const headers = Array.from(response.headers.entries());
      await new Promise<void>((resolve) => {
        try {
          const tx = db.transaction(FILE_STORE, 'readwrite');
          tx.objectStore(FILE_STORE).put(
            {
              status: response.status,
              headers,
              buffer,
            } satisfies StoredResponse,
            key,
          );
          tx.oncomplete = () => resolve();
          tx.onerror = () => resolve();
        } catch {
          resolve();
        }
      });
    },
  };
}
