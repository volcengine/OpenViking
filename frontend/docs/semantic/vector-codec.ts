const DB_NAME = 'ov-ui-icons-semantic';
const VECTOR_STORE = 'vectors';
const DB_VERSION = 1;

export interface StaticVectorsPayload {
  model: string;
  dim: number;
  ids: string[];
  scales: number[];
  int8Base64: string;
}

export interface CachedVectorPayload {
  fingerprint: string;
  dim: number;
  ids: string[];
  buffer: ArrayBuffer;
}

export function decodeInt8Vectors(
  expectedModel: string,
  payload: StaticVectorsPayload,
): { ids: string[]; vectors: Float32Array[] } | null {
  if (
    payload.model !== expectedModel ||
    payload.dim <= 0 ||
    payload.ids.length === 0 ||
    !payload.int8Base64
  ) {
    return null;
  }
  const raw = atob(payload.int8Base64);
  const bytes = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i += 1) bytes[i] = raw.charCodeAt(i);
  const quantized = new Int8Array(bytes.buffer);
  const { dim, scales, ids } = payload;
  const vectors: Float32Array[] = [];

  for (let i = 0; i < ids.length; i += 1) {
    const scale = scales[i] ?? 1;
    const vec = new Float32Array(dim);
    const offset = i * dim;
    for (let j = 0; j < dim; j += 1) {
      vec[j] = (quantized[offset + j] ?? 0) * scale;
    }
    vectors.push(vec);
  }
  return { ids: [...ids], vectors };
}

export function fingerprintDocs(
  modelId: string,
  docs: readonly { id: string; text: string }[],
): string {
  let hash = 2166136261;
  for (const item of docs) {
    const str = `${item.id}=${item.text}\n`;
    for (let i = 0; i < str.length; i += 1) {
      hash ^= str.charCodeAt(i);
      hash = Math.imul(hash, 16777619);
    }
  }
  return `${modelId}:${docs.length}:${(hash >>> 0).toString(16)}`;
}

function openDb(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === 'undefined') return Promise.resolve(null);
  return new Promise((resolve) => {
    try {
      const request = indexedDB.open(DB_NAME, DB_VERSION);
      request.onupgradeneeded = () => {
        if (!request.result.objectStoreNames.contains(VECTOR_STORE)) {
          request.result.createObjectStore(VECTOR_STORE);
        }
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

export async function readCachedVectors(
  key: string,
  fingerprint: string,
): Promise<{ ids: string[]; vectors: Float32Array[] } | null> {
  const db = await openDb();
  if (!db) return null;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(VECTOR_STORE, 'readonly');
      const req = tx.objectStore(VECTOR_STORE).get(key);
      req.onsuccess = () => {
        const value = req.result as CachedVectorPayload | undefined;
        if (
          !value ||
          value.fingerprint !== fingerprint ||
          !value.buffer ||
          value.dim <= 0
        ) {
          resolve(null);
          return;
        }
        const flat = new Float32Array(value.buffer);
        const vectors = value.ids.map((_, i) =>
          flat.subarray(i * value.dim, (i + 1) * value.dim),
        );
        resolve({ ids: value.ids, vectors });
      };
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

export async function writeCachedVectors(
  key: string,
  payload: CachedVectorPayload,
): Promise<void> {
  const db = await openDb();
  if (!db) return;
  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction(VECTOR_STORE, 'readwrite');
      tx.objectStore(VECTOR_STORE).put(payload, key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    } catch {
      resolve();
    }
  });
}
