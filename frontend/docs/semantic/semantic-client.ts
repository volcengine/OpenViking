import type { StaticVectorsPayload } from './vector-codec';

export type SemanticSearchStatus = 'loading' | 'ready' | 'fallback';

export interface DocSemanticChunk {
  id: string;
  title: string;
  header: string;
  link: string;
  snippet: string;
}

interface DocsVectorsJson {
  model: string;
  lang: 'zh' | 'en';
  dim: number;
  chunks: DocSemanticChunk[];
  scales: number[];
  int8Base64: string;
}

interface WorkerResponse {
  type: 'ready' | 'fallback' | 'results';
  host?: string;
  requestId?: number;
  scores?: [string, number][];
}

const HOST_STORAGE_KEY = 'ov-ui-icons-semantic-host';

let sharedWorker: Worker | null = null;
let sharedStatus: SemanticSearchStatus = 'loading';
let sharedStarted = false;
let nextRequestId = 0;

const statusListeners = new Set<(status: SemanticSearchStatus) => void>();
const resultListeners = new Map<
  number,
  (scores: ReadonlyMap<string, number>) => void
>();
const registeredCorpora = new Set<string>();
const pendingRegistrations: {
  corpus: string;
  payload?: StaticVectorsPayload | null;
  fallbackDocs?: readonly { id: string; text: string }[];
}[] = [];
const docsCorpusPromises = new Map<
  'zh' | 'en',
  Promise<Map<string, DocSemanticChunk> | null>
>();

function readPreferredHost(): string | undefined {
  try {
    return window.localStorage.getItem(HOST_STORAGE_KEY) ?? undefined;
  } catch {
    return undefined;
  }
}

function savePreferredHost(host?: string) {
  if (!host) return;
  try {
    window.localStorage.setItem(HOST_STORAGE_KEY, host);
  } catch {
    // Ignore storage quota / privacy mode errors.
  }
}

function setSharedStatus(next: SemanticSearchStatus) {
  sharedStatus = next;
  for (const listener of statusListeners) listener(next);
}

export function getSemanticStatus(): SemanticSearchStatus {
  return sharedStatus;
}

export function subscribeSemanticStatus(
  listener: (status: SemanticSearchStatus) => void,
): () => void {
  statusListeners.add(listener);
  listener(sharedStatus);
  return () => statusListeners.delete(listener);
}

export function warmupSemanticWorker(): void {
  if (sharedStarted) return;
  sharedStarted = true;
  if (typeof window === 'undefined' || typeof Worker === 'undefined') {
    setSharedStatus('fallback');
    return;
  }
  try {
    const worker = new Worker(
      new URL('./semantic.worker.ts', import.meta.url),
      { type: 'module' },
    );
    sharedWorker = worker;
    worker.addEventListener(
      'message',
      (event: MessageEvent<WorkerResponse>) => {
        const data = event.data;
        if (data.type === 'ready') {
          savePreferredHost(data.host);
          setSharedStatus('ready');
        } else if (data.type === 'fallback') {
          setSharedStatus('fallback');
        } else if (data.type === 'results' && data.requestId !== undefined) {
          const resolve = resultListeners.get(data.requestId);
          resultListeners.delete(data.requestId);
          resolve?.(new Map(data.scores ?? []));
        }
      },
    );
    worker.addEventListener('error', () => setSharedStatus('fallback'));
    worker.postMessage({
      type: 'warmup',
      preferredHost: readPreferredHost(),
    });
    for (const item of pendingRegistrations) {
      worker.postMessage({ type: 'register-corpus', ...item });
    }
    pendingRegistrations.length = 0;
  } catch {
    setSharedStatus('fallback');
  }
}

export function registerSemanticCorpus(
  corpus: string,
  payload?: StaticVectorsPayload | null,
  fallbackDocs?: readonly { id: string; text: string }[],
): void {
  if (registeredCorpora.has(corpus)) return;
  registeredCorpora.add(corpus);
  if (sharedWorker) {
    sharedWorker.postMessage({
      type: 'register-corpus',
      corpus,
      payload,
      fallbackDocs,
    });
  } else {
    pendingRegistrations.push({ corpus, payload, fallbackDocs });
  }
}

export function querySemanticCorpus(
  corpus: string,
  query: string,
  options?: { topK?: number; timeoutMs?: number },
): Promise<ReadonlyMap<string, number>> {
  const trimmed = query.trim();
  if (!trimmed || sharedStatus !== 'ready' || !sharedWorker) {
    return Promise.resolve(new Map());
  }
  const requestId = ++nextRequestId;
  const timeoutMs = options?.timeoutMs ?? 1500;
  return new Promise((resolve) => {
    const timer = window.setTimeout(() => {
      resultListeners.delete(requestId);
      resolve(new Map());
    }, timeoutMs);
    resultListeners.set(requestId, (scores) => {
      window.clearTimeout(timer);
      resolve(scores);
    });
    sharedWorker?.postMessage({
      type: 'search',
      requestId,
      corpus,
      query: trimmed,
      topK: options?.topK,
    });
  });
}

export function preloadDocsSemanticCorpus(
  lang: 'zh' | 'en',
): Promise<Map<string, DocSemanticChunk> | null> {
  const existing = docsCorpusPromises.get(lang);
  if (existing) return existing;
  const promise = (async () => {
    try {
      const res = await fetch(`/ui/semantic/docs-vectors-${lang}.json`);
      if (!res.ok) return null;
      const data = (await res.json()) as DocsVectorsJson;
      if (!data.chunks?.length || !data.int8Base64) return null;
      const map = new Map<string, DocSemanticChunk>();
      for (const chunk of data.chunks) map.set(chunk.id, chunk);
      registerSemanticCorpus(`docs-${lang}`, {
        model: data.model,
        dim: data.dim,
        ids: data.chunks.map((chunk) => chunk.id),
        scales: data.scales,
        int8Base64: data.int8Base64,
      });
      return map;
    } catch {
      return null;
    }
  })();
  docsCorpusPromises.set(lang, promise);
  return promise;
}
