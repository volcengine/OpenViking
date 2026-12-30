import { build, type Kernel } from './step-mesh';
import { STEP_BYTES } from '../../file-viewer/adapters/step';
import { prepareModel } from '../model-geometry';
import {
  modelLimitError,
  validateModel,
  workerUnavailableError,
} from '../model-limits';
import { serializeModel } from '../model-transfer';
import type {
  ModelWorkerRequest,
  ModelWorkerResponse,
} from '../model-worker-protocol';

// Replaced by the optional host build. Never resolve a WASM URL from a model.
declare const __STEP_BINARY__: string;
declare const __STEP_DIGEST__: string;
const scope = globalThis as unknown as {
  onmessage: (event: MessageEvent<ModelWorkerRequest>) => void;
  postMessage: (value: ModelWorkerResponse, transfer?: Transferable[]) => void;
};

async function kernel(): Promise<Kernel> {
  try {
    const bytes = Uint8Array.from(atob(__STEP_BINARY__), (c) =>
      c.charCodeAt(0),
    );
    const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
    if (
      Array.from(hash, (n) => n.toString(16).padStart(2, '0')).join('') !==
      __STEP_DIGEST__
    )
      throw new Error('Invalid STEP engine');
    const { instance } = await WebAssembly.instantiate(bytes, {});
    return instance.exports as unknown as Kernel;
  } catch (error) {
    throw workerUnavailableError(error);
  }
}

async function read({ source, maxFileBytes }: ModelWorkerRequest) {
  const cap = Math.min(
    STEP_BYTES,
    typeof maxFileBytes === 'number' ? maxFileBytes : STEP_BYTES,
  );
  if (typeof source !== 'string') {
    if (source.size > cap) throw modelLimitError();
    return new Uint8Array(await source.arrayBuffer());
  }
  const url = new URL(source);
  if (!['http:', 'https:', 'blob:'].includes(url.protocol))
    throw new Error('Invalid model source');
  const response = await fetch(url, { credentials: 'omit' });
  if (!response.ok || !response.body) throw new Error('Cannot read model');
  const reader = response.body.getReader();
  const chunks: Uint8Array<ArrayBuffer>[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > cap) {
      await reader.cancel();
      throw modelLimitError();
    }
    chunks.push(value);
  }
  return new Uint8Array(await new Blob(chunks).arrayBuffer());
}

scope.onmessage = async ({ data }) => {
  try {
    if (data.format !== 'step') throw new Error('Unexpected format');
    scope.postMessage({ type: 'phase', phase: 'reading' });
    const [k, bytes] = await Promise.all([kernel(), read(data)]);
    scope.postMessage({ type: 'phase', phase: 'parsing' });
    const group = build(k, bytes);
    scope.postMessage({ type: 'phase', phase: 'preparing' });
    validateModel(group);
    prepareModel(group, { smoothNormals: false });
    const { packet, transfers } = serializeModel(group, []);
    scope.postMessage({ type: 'loaded', packet }, transfers);
  } catch (cause) {
    const error = cause instanceof Error ? cause : new Error('STEP failed');
    const reason = 'downloadReason' in error ? error.downloadReason : undefined;
    scope.postMessage({
      type: 'error',
      message: error.message,
      downloadReason:
        reason === '3d-security-limit' || reason === '3d-worker-unavailable'
          ? reason
          : undefined,
    });
  }
};
