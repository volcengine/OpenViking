// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// The private pipe of the process that started this host. Only it can name the
// sessions the socket admits, change model settings, or write credentials; a
// session connection has no method for either.

import type { Readable, Writable } from 'node:stream';
import type { ModelControl } from './control.ts';
import { LineFramer, MAX_FRAME_BYTES } from './framer.ts';
import { errorFrame, PROTOCOL_ID, PROTOCOL_VERSION, ProtocolError, requestParams } from './protocol.ts';
import type { ListenOptions, SessionSpec } from './types.ts';

type Params = Record<string, any>;
export interface HostControl {
  listen(options: ListenOptions): Promise<void>;
  register(token: string, spec: SessionSpec, ttlMs?: number): void;
  // Ends the process once the answer to `shutdown` has been written.
  shutdown(): void;
}

export function pipeMethods({ host, models }: { host: HostControl; models: ModelControl }) {
  const methods: Record<string, (params: Params) => unknown> = {
    'host/listen': async (params) => { await host.listen(params as ListenOptions); return { pid: process.pid }; },
    'host/register': ({ token, spec, ttlMs }) => { host.register(token, spec, ttlMs); return {}; },
    'superagent/llm/models': (params) => models.models(params),
    'superagent/llm/model/info': (params) => models.modelInfo(params),
    'superagent/settings/describe': (params) => models.describeSettings(params),
    'superagent/settings/mutate': (params) => models.mutateSettings(params),
    'superagent/credentials/set': (params) => models.setCredential(params),
    'superagent/credentials/unset': (params) => models.unsetCredential(params),
    shutdown: () => { host.shutdown(); return {}; },
  };
  // Added last: the advertised methods are the ones above.
  const advertised = Object.keys(methods);
  methods['superagent/hello'] = () => ({ protocol: PROTOCOL_ID, version: PROTOCOL_VERSION, methods: advertised });
  return methods;
}

export function servePipe({ input, output, methods, onEnd }: {
  input: Readable; output: Writable;
  methods: Record<string, (params: Params) => unknown>;
  onEnd: () => void;
}): void {
  // stdout carries the protocol only; an answer that cannot be serialized is
  // still an answer.
  const send = (frame: any) => {
    let text;
    try { text = JSON.stringify({ jsonrpc: '2.0', ...frame }); } catch {
      text = JSON.stringify({ jsonrpc: '2.0', id: frame.id, error: { code: -32603, message: 'the response could not be serialized' } });
    }
    output.write(`${text}\n`);
  };
  const answer = async (frame: any) => {
    try {
      if (!Object.hasOwn(methods, frame.method)) throw new ProtocolError(-32601, `Unsupported host method: ${frame.method}`);
      send({ id: frame.id, result: await methods[frame.method](requestParams(frame.params)) ?? {} });
    } catch (error) {
      send({ id: frame.id, error: errorFrame(error, frame.method) });
    }
  };
  const framer = new LineFramer({
    onFrame: (text) => {
      let frame;
      try { frame = JSON.parse(text); } catch { return; }
      if (frame?.id !== undefined && typeof frame.method === 'string') void answer(frame);
    },
    onOversized: () => console.error(`OVSA host dropped a request frame over ${MAX_FRAME_BYTES} bytes`),
  });
  let ended = false;
  const end = () => {
    if (ended) return;
    ended = true;
    framer.end();
    onEnd();
  };
  input.on('data', (chunk) => framer.push(chunk));
  input.once('end', end);
  input.once('close', end);
  input.once('error', end);
}
