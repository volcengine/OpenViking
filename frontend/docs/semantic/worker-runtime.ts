import { env, pipeline } from '@huggingface/transformers';
import { createIndexedDbModelCache } from './model-cache';

export const SEMANTIC_MODEL_ID = 'Xenova/bge-small-zh-v1.5';
const MODEL_HOSTS = ['https://huggingface.co/', 'https://hf-mirror.com/'];
const WASM_CDN_HOSTS = [
  'https://fastly.jsdelivr.net/npm/',
  'https://cdn.jsdelivr.net/npm/',
  'https://unpkg.com/',
];

export type EmbeddingExtractor = (
  input: string | string[],
  options: { pooling: 'cls' | 'mean'; normalize: boolean },
) => Promise<{ data: Float32Array; dims: number[] }>;

async function probeUrl(url: string, timeoutMs: number): Promise<void> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      method: 'GET',
      signal: controller.signal,
      mode: 'cors',
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}

export async function orderModelHosts(
  preferredHost?: string,
): Promise<string[]> {
  if (preferredHost && MODEL_HOSTS.includes(preferredHost)) {
    return [preferredHost, ...MODEL_HOSTS.filter((h) => h !== preferredHost)];
  }
  try {
    const fastest = await Promise.any(
      MODEL_HOSTS.map(async (host) => {
        await probeUrl(
          `${host}${SEMANTIC_MODEL_ID}/resolve/main/tokenizer_config.json`,
          6000,
        );
        return host;
      }),
    );
    return [fastest, ...MODEL_HOSTS.filter((h) => h !== fastest)];
  } catch {
    return [...MODEL_HOSTS];
  }
}

export async function configureWasmPaths(): Promise<void> {
  const onnxWasm = env.backends.onnx.wasm;
  if (!onnxWasm) return;
  const localPrefix = `${globalThis.location.origin}/ui/ort-wasm/`;
  try {
    await probeUrl(`${localPrefix}ort-wasm-simd-threaded.jsep.mjs`, 3000);
    onnxWasm.wasmPaths = localPrefix;
    return;
  } catch {
    // Fall back to external CDN if same-origin WASM route is absent.
  }
  const ortVersion = (env.backends.onnx as { versions?: { web?: string } })
    .versions?.web;
  if (!ortVersion) return;
  try {
    const wasmHost = await Promise.any(
      WASM_CDN_HOSTS.map(async (host) => {
        await probeUrl(
          `${host}onnxruntime-web@${ortVersion}/dist/ort-wasm-simd-threaded.jsep.mjs`,
          6000,
        );
        return host;
      }),
    );
    onnxWasm.wasmPaths = `${wasmHost}onnxruntime-web@${ortVersion}/dist/`;
  } catch {
    // Keep library default wasmPaths.
  }
}

export async function loadPipelineWithFallback(
  orderedHosts: readonly string[],
): Promise<{ loaded: EmbeddingExtractor; host: string }> {
  const hasCacheApi = typeof caches !== 'undefined';
  const idbCache = hasCacheApi ? undefined : createIndexedDbModelCache();
  let lastError: unknown;
  for (const host of orderedHosts) {
    try {
      env.allowLocalModels = false;
      env.useBrowserCache = hasCacheApi;
      env.useCustomCache = !hasCacheApi && Boolean(idbCache);
      if (idbCache) (env as { customCache?: unknown }).customCache = idbCache;
      env.remoteHost = host;
      const loaded = (await pipeline('feature-extraction', SEMANTIC_MODEL_ID, {
        dtype: 'q8',
      })) as unknown as EmbeddingExtractor;
      return { loaded, host };
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError instanceof Error
    ? lastError
    : new Error('All model hosts failed');
}
