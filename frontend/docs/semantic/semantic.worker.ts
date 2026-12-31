import {
  decodeInt8Vectors,
  fingerprintDocs,
  readCachedVectors,
  writeCachedVectors,
  type StaticVectorsPayload,
} from './vector-codec';
import {
  SEMANTIC_MODEL_ID,
  configureWasmPaths,
  loadPipelineWithFallback,
  orderModelHosts,
  type EmbeddingExtractor,
} from './worker-runtime';

interface WarmupMessage {
  type: 'warmup';
  preferredHost?: string;
}

interface RegisterCorpusMessage {
  type: 'register-corpus';
  corpus: string;
  payload?: StaticVectorsPayload | null;
  fallbackDocs?: readonly { id: string; text: string }[];
}

interface SearchMessage {
  type: 'search';
  requestId: number;
  corpus: string;
  query: string;
  topK?: number;
}

type IncomingMessage = WarmupMessage | RegisterCorpusMessage | SearchMessage;

interface CorpusIndex {
  ids: string[];
  vectors: Float32Array[];
}

let extractor: EmbeddingExtractor | null = null;
let warmupPromise: Promise<void> | null = null;
const corpora = new Map<string, CorpusIndex>();
const pendingFallbackCorpora = new Map<
  string,
  readonly { id: string; text: string }[]
>();

async function buildFallbackCorpus(
  corpus: string,
  docs: readonly { id: string; text: string }[],
  loaded: EmbeddingExtractor,
): Promise<CorpusIndex> {
  const key = `${SEMANTIC_MODEL_ID}:${corpus}`;
  const fingerprint = fingerprintDocs(SEMANTIC_MODEL_ID, docs);
  const cached = await readCachedVectors(key, fingerprint);
  if (cached) return cached;
  const output = await loaded(
    docs.map((item) => item.text),
    { pooling: 'cls', normalize: true },
  );
  const dim = output.dims[output.dims.length - 1] ?? 512;
  const flat = new Float32Array(output.data);
  const ids = docs.map((item) => item.id);
  const vectors = ids.map((_, i) => flat.subarray(i * dim, (i + 1) * dim));
  void writeCachedVectors(key, {
    fingerprint,
    dim,
    ids,
    buffer: flat.buffer.slice(0),
  });
  return { ids, vectors };
}

function handleWarmup(preferredHost?: string) {
  if (warmupPromise) return warmupPromise;
  warmupPromise = (async () => {
    try {
      const [orderedHosts] = await Promise.all([
        orderModelHosts(preferredHost),
        configureWasmPaths(),
      ]);
      const { loaded, host } = await loadPipelineWithFallback(orderedHosts);
      extractor = loaded;
      for (const [corpus, docs] of pendingFallbackCorpora) {
        if (!corpora.has(corpus)) {
          corpora.set(corpus, await buildFallbackCorpus(corpus, docs, loaded));
        }
      }
      pendingFallbackCorpora.clear();
      globalThis.postMessage({ type: 'ready', host });
    } catch {
      globalThis.postMessage({ type: 'fallback' });
    }
  })();
  return warmupPromise;
}

async function handleRegisterCorpus(msg: RegisterCorpusMessage) {
  if (msg.payload) {
    const decoded = decodeInt8Vectors(SEMANTIC_MODEL_ID, msg.payload);
    if (decoded) {
      corpora.set(msg.corpus, decoded);
      return;
    }
  }
  if (!msg.fallbackDocs?.length) return;
  if (extractor) {
    corpora.set(
      msg.corpus,
      await buildFallbackCorpus(msg.corpus, msg.fallbackDocs, extractor),
    );
  } else {
    pendingFallbackCorpora.set(msg.corpus, msg.fallbackDocs);
  }
}

async function handleSearch(msg: SearchMessage) {
  const index = corpora.get(msg.corpus);
  if (!extractor || !index || index.vectors.length === 0) {
    globalThis.postMessage({
      type: 'results',
      requestId: msg.requestId,
      scores: [],
    });
    return;
  }
  try {
    const prompt = `为这个句子生成表示以用于检索相关文章：${msg.query}`;
    const output = await extractor(prompt, { pooling: 'cls', normalize: true });
    const q = output.data;
    const scores: [string, number][] = [];
    for (let i = 0; i < index.ids.length; i += 1) {
      const vec = index.vectors[i]!;
      let sum = 0;
      const len = Math.min(q.length, vec.length);
      for (let j = 0; j < len; j += 1) sum += (q[j] ?? 0) * (vec[j] ?? 0);
      scores.push([index.ids[i]!, sum]);
    }
    if (msg.topK && scores.length > msg.topK) {
      scores.sort((a, b) => b[1] - a[1]);
      scores.length = msg.topK;
    }
    globalThis.postMessage({
      type: 'results',
      requestId: msg.requestId,
      scores,
    });
  } catch {
    globalThis.postMessage({
      type: 'results',
      requestId: msg.requestId,
      scores: [],
    });
  }
}

globalThis.addEventListener(
  'message',
  (event: MessageEvent<IncomingMessage>) => {
    const payload = event.data;
    if (payload.type === 'warmup') {
      void handleWarmup(payload.preferredHost);
    } else if (payload.type === 'register-corpus') {
      void handleRegisterCorpus(payload);
    } else if (payload.type === 'search') {
      void handleSearch(payload);
    }
  },
);
