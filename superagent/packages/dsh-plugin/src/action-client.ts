// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// The daemon's action API (actions/api.mjs), as one session of this host uses
// it: HTTP over the daemon's local socket under the session's own authority.
// The process environment carries neither, so a shell command here cannot act
// for the session.

import http from 'node:http';

const AUTHORITY_HEADER = 'x-agent-authority';
const CLIENT_HEADER = 'x-agent-client';
const LIST_TIMEOUT_MS = 30_000;
const CHECK_TIMEOUT_MS = 5_000;

export interface CoreTool { name: string; description: string; inputSchema: unknown; timeoutMs?: number }
export interface CoreResult { text: string; data?: any; images?: unknown[] }

export class ActionClient {
  private readonly socketPath: string;
  private readonly authority: string;
  private readonly signal: AbortSignal;

  // `signal` ends every call: the session's authority is over with it.
  constructor({ socketPath, authority, signal }: { socketPath: string; authority: string; signal: AbortSignal }) {
    this.socketPath = socketPath;
    this.authority = authority;
    this.signal = signal;
  }

  async tools(): Promise<CoreTool[]> {
    return (await this.request('GET', '/v1/tools', null, AbortSignal.timeout(LIST_TIMEOUT_MS))).tools;
  }

  // `inline_images`: the daemon reduces the images a tool hands back to what a
  // model takes, and sends them along as content blocks.
  async call(tool: string, input: unknown, signal?: AbortSignal): Promise<CoreResult> {
    const response = await this.request('POST', '/v1/call', { tool, input, inline_images: true }, signal);
    if (!response.ok) throw new Error(response.error || 'agent tool failed');
    return response.result;
  }

  // Why the router may not make this call now, or null.
  async checkRouterTool(tool: string): Promise<string | null> {
    const response = await this.request('POST', '/v1/router-tool-check', { tool }, AbortSignal.timeout(CHECK_TIMEOUT_MS));
    if (!response.ok) throw new Error(response.error || 'router budget unavailable');
    return response.result?.reason ?? null;
  }

  private request(method: string, path: string, body: unknown, signal?: AbortSignal): Promise<any> {
    const payload = body === null ? '' : JSON.stringify(body);
    return new Promise((resolve, reject) => {
      const request = http.request({
        socketPath: this.socketPath, path, method,
        signal: signal ? AbortSignal.any([this.signal, signal]) : this.signal,
        headers: {
          [AUTHORITY_HEADER]: this.authority,
          [CLIENT_HEADER]: 'dsh-host',
          ...(body === null ? {} : { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) }),
        },
      }, (response) => {
        let output = '';
        response.setEncoding('utf8');
        response.once('error', reject);
        response.on('data', (chunk) => { output += chunk; });
        response.on('end', () => {
          try { resolve(JSON.parse(output)); } catch {
            reject(new Error(`agent tool endpoint returned HTTP ${response.statusCode}`));
          }
        });
      });
      request.once('error', reject);
      request.end(payload);
    });
  }
}
