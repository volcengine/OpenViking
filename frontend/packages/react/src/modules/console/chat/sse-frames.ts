import { isAbortError, parseJson } from '../../../client/response.js';
import { decodeEventStream } from '../../../client/sse.js';
import type { OvStreamEvent } from '../../../client/types.js';
import {
  extractErrorMessage,
  type VikingBotProtocolStreamInput,
} from './protocol-common.js';

function createAbortRace(signal?: AbortSignal) {
  let releaseAbort: (() => void) | undefined;
  const aborted = new Promise<'aborted'>((resolve) => {
    releaseAbort = () => resolve('aborted');
  });
  let cleanupExtra: (() => void) | undefined;
  const onAbort = () => {
    releaseAbort?.();
    cleanupExtra?.();
  };
  if (signal) {
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
  }
  return {
    race: <T>(promise: Promise<T>): Promise<T | 'aborted'> =>
      signal?.aborted
        ? Promise.resolve('aborted')
        : Promise.race([promise, aborted]),
    onAbortCleanup: (fn: () => void) => {
      cleanupExtra = fn;
      if (signal?.aborted) fn();
    },
    detach: () => {
      signal?.removeEventListener('abort', onAbort);
    },
  };
}

async function readErrorBody(
  response: Response,
  guard: ReturnType<typeof createAbortRace>,
  signal?: AbortSignal,
): Promise<string | null> {
  if (!response.body) return '';
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let text = '';
  let finished = false;
  guard.onAbortCleanup(() => {
    void reader.cancel().catch(() => {});
  });
  try {
    for (;;) {
      const next = await guard.race(reader.read());
      if (next === 'aborted' || signal?.aborted) return null;
      if (next.done) {
        finished = true;
        text += decoder.decode();
        return text;
      }
      text += decoder.decode(next.value, { stream: true });
    }
  } catch (error) {
    if (signal?.aborted || isAbortError(error)) return null;
    throw error;
  } finally {
    if (!finished) {
      await reader.cancel().catch(() => {});
    }
    reader.releaseLock();
  }
}

async function* readDecodedStream(
  stream: ReadableStream<Uint8Array>,
  signal?: AbortSignal,
): AsyncGenerator<OvStreamEvent> {
  const reader = decodeEventStream(stream).getReader();
  const guard = createAbortRace(signal);
  guard.onAbortCleanup(() => {
    void reader.cancel().catch(() => {});
  });
  try {
    for (;;) {
      const next = await guard.race(reader.read());
      if (next === 'aborted' || signal?.aborted || next.done) return;
      yield next.value;
    }
  } catch (error) {
    if (signal?.aborted || isAbortError(error)) return;
    throw error;
  } finally {
    guard.detach();
    void reader.cancel().catch(() => {});
  }
}

async function* readAsyncEvents(
  source: AsyncIterable<OvStreamEvent>,
  signal?: AbortSignal,
): AsyncGenerator<OvStreamEvent> {
  const iterator = source[Symbol.asyncIterator]();
  const guard = createAbortRace(signal);
  let finished = false;
  guard.onAbortCleanup(() => {
    void iterator.return?.().catch(() => {});
  });
  try {
    for (;;) {
      const next = await guard.race(iterator.next());
      if (next === 'aborted' || signal?.aborted) return;
      if (next.done) {
        finished = true;
        return;
      }
      yield next.value;
    }
  } catch (error) {
    if (signal?.aborted || isAbortError(error)) return;
    throw error;
  } finally {
    guard.detach();
    if (!finished) {
      void iterator.return?.().catch(() => {});
    }
  }
}

export async function* readProtocolSseFrames(
  source: VikingBotProtocolStreamInput,
  signal?: AbortSignal,
): AsyncGenerator<OvStreamEvent> {
  if (signal?.aborted) return;
  if (source instanceof Response) {
    const guard = createAbortRace(signal);
    guard.onAbortCleanup(() => {
      void source.body?.cancel().catch(() => {});
    });
    try {
      if (!source.ok) {
        const raw = await readErrorBody(source, guard, signal);
        if (raw === null) return;
        const detail = extractErrorMessage(parseJson(raw) ?? raw, '');
        throw new Error(
          detail
            ? `HTTP ${source.status}: ${detail}`
            : `HTTP ${source.status} ${source.statusText}`.trim(),
        );
      }
      const contentType = source.headers.get('content-type') ?? '';
      if (
        contentType &&
        !contentType.toLowerCase().includes('text/event-stream')
      ) {
        const raw = await readErrorBody(source, guard, signal);
        if (raw === null) return;
        const detail = extractErrorMessage(parseJson(raw) ?? raw, '');
        throw new Error(detail || `Unexpected content-type: ${contentType}`);
      }
      if (!source.body) {
        throw new Error('Response body is empty');
      }
    } finally {
      guard.detach();
    }
    yield* readDecodedStream(source.body, signal);
    return;
  }
  if (typeof (source as ReadableStream<Uint8Array>).getReader === 'function') {
    yield* readDecodedStream(source as ReadableStream<Uint8Array>, signal);
    return;
  }
  yield* readAsyncEvents(source as AsyncIterable<OvStreamEvent>, signal);
}
