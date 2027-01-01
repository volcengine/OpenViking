import assert from 'node:assert/strict';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

export async function collectEvents(source) {
  const events = [];
  for await (const event of source) events.push(event);
  return events;
}

export async function* jsonFrames(items) {
  for (const item of items) {
    if (typeof item === 'string') yield { data: item };
    else if (item && typeof item === 'object' && 'data' in item) {
      const d =
        typeof item.data === 'string' ? item.data : JSON.stringify(item.data);
      yield { ...(item.event ? { event: item.event } : {}), data: d };
    } else yield { data: JSON.stringify(item) };
  }
}

const fmt = (f) => {
  if (typeof f === 'string') return `data: ${f}\n\n`;
  if (f && typeof f === 'object' && 'data' in f) {
    const d = typeof f.data === 'string' ? f.data : JSON.stringify(f.data);
    return `${f.event ? `event: ${f.event}\n` : ''}data: ${d}\n\n`;
  }
  return `data: ${JSON.stringify(f)}\n\n`;
};

export const sseStream = (frames) =>
  new ReadableStream({
    start(c) {
      for (const f of frames) c.enqueue(new TextEncoder().encode(fmt(f)));
      c.close();
    },
  });

export const res = (body, status = 200, type = 'text/event-stream') =>
  new Response(body, { status, headers: { 'content-type': type } });

export const sseResponse = (frames) => res(sseStream(frames));

export const hangingStream = (onCancel) =>
  new ReadableStream({
    pull: () => new Promise(() => {}),
    cancel: () => onCancel?.(),
  });

export const hangingIterable = (onReturn) => ({
  [Symbol.asyncIterator]: () => ({
    next: () => new Promise(() => {}),
    return: () => (
      onReturn?.(),
      Promise.resolve({ value: undefined, done: true })
    ),
  }),
});

export async function expectAbortSilent(readEvents, makeInput) {
  const ac = new AbortController();
  setTimeout(() => ac.abort(), 10);
  const ev = await collectEvents(
    readEvents(makeInput(), { signal: ac.signal }),
  );
  assert.deepEqual(ev, []);
}

export async function accumulateParts(events, turnId = 'turn') {
  if (!process.env.OV_UI_TEST_HOOKS) return undefined;
  const { createChatAccumulator } = await import(
    pathToFileURL(join(process.env.OV_UI_TEST_HOOKS, 'bot-aggregate.js'))
  );
  const acc = createChatAccumulator(turnId);
  for (const event of events) acc.apply(event);
  return acc.finish();
}

export const rs = (type, extra) => ({ type, ...extra });
export const rsAdd = (i, id, type, extra) =>
  rs('response.output_item.added', {
    output_index: i,
    item: { id, type, ...extra },
  });
export const rsDone = (i, id, type, extra) =>
  rs('response.output_item.done', {
    output_index: i,
    item: { id, type, ...extra },
  });
export const rsCall = (done, i, id, call_id, type, name, extra) =>
  (done ? rsDone : rsAdd)(i, id, type, { call_id, name, ...extra });
export const rsArg = (k, id, i, f, v) =>
  rs(`response.${k}`, { item_id: id, output_index: i, [f]: v });
export const rsPart = (k, id, i, idxKey, idx, f, v) =>
  rs(`response.${k}`, { item_id: id, output_index: i, [idxKey]: idx, [f]: v });
export const an = (type, extra) => ({ event: type, data: { type, ...extra } });
export const anStart = (i, type, extra) =>
  an('content_block_start', { index: i, content_block: { type, ...extra } });
export const anDelta = (i, type, extra) =>
  an('content_block_delta', { index: i, delta: { type, ...extra } });
export const anStop = (i) => an('content_block_stop', { index: i });
export const cc = (delta, finish_reason) => ({
  choices: [{ index: 0, delta, ...(finish_reason && { finish_reason }) }],
});
export const ccTool = (index, id, name, args) => ({
  ...(index !== undefined && { index }),
  ...(id && { id }),
  function: { ...(name !== undefined && { name }), arguments: args },
});
export const textOf = (events) =>
  events
    .filter((e) => e.type === 'text')
    .map((e) => e.text)
    .join('');
export const hasTool = (events, id, status, check) =>
  events.some(
    (e) =>
      e.type === 'tool' &&
      e.part.id === id &&
      (!status || e.part.status === status) &&
      (!check || check(e.part)),
  );
