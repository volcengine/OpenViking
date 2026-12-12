// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// A worker session outlives its turn, but a turn's authority token does not.
// This is the live counterpart of the plugin and lease assertions: one real
// DSH session runs two model turns, each calling the session's MCP tool, and
// the second call must carry the token minted for the second turn rather than
// the revoked one from the first.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { startActionApi, stopActionApi } from '../src/actions/api.mjs';
import { PersonalAgentDaemon } from '../src/daemon.mjs';
import { DshWorkerPool } from '../src/dsh-worker.mjs';
import { createLogger } from '../src/logger.mjs';
import { localSocketPath } from '../src/platform/index.mjs';
import { startFakeProvider } from './fake-provider.mjs';
import { realDshAvailability } from './real-dsh.mjs';

const availability = await realDshAvailability();
const liveSkip = availability.ok ? false : availability.reason;
const logger = createLogger('error');
const TOOL = 'mcp__personal_agent__task_report';

// The fake model calls the MCP tool once per user turn and answers with text
// after it has seen that turn's tool result.
function toolCall(body) {
  const messages = Array.isArray(body?.messages) ? body.messages : [];
  const last = messages.at(-1);
  const hasToolResult = Array.isArray(last?.content) && last.content.some(part => part?.type === 'tool_result');
  const hasTool = Array.isArray(body?.tools) && body.tools.some(tool => tool?.name === TOOL);
  if (!hasTool || hasToolResult) return null;
  return { id: `call-${messages.length}`, name: TOOL, input: {} };
}

test('a reused worker session calls MCP with the authority of each turn', { skip: liveSkip }, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ovsa-dsh-authority-'));
  const dataDir = path.join(root, 'data');
  const workspace = path.join(root, 'workspace');
  const home = path.join(root, 'home');
  const taskDir = path.join(workspace, 'tasks', 't25');
  for (const dir of [dataDir, workspace, home, taskDir]) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const previous = {
    HOME: process.env.HOME,
    DEEPSEEK_BASE_URL: process.env.DEEPSEEK_BASE_URL,
    DEEPSEEK_API_KEY: process.env.DEEPSEEK_API_KEY,
  };
  process.env.HOME = home;
  const provider = await startFakeProvider({ reply: 'done', toolCall });
  process.env.DEEPSEEK_BASE_URL = provider.baseURL;
  process.env.DEEPSEEK_API_KEY = 'live-fixture-key';

  const socketPath = localSocketPath(dataDir);
  const state = { valid: new Set(['authority-token-1']), calls: [] };
  const api = await startActionApi({
    socketPath, logger,
    service: {
      tools: ({ authority }) => (state.valid.has(authority)
        ? [{ name: 'task_report', description: 'report', inputSchema: { type: 'object', properties: {} } }]
        : []),
      async call(tool, input, { authority }) {
        state.calls.push({ tool, authority });
        if (!state.valid.has(authority)) throw new Error(`authority ${authority} was revoked`);
        return { text: 'reported' };
      },
    },
  });
  let client = null;
  t.after(async () => {
    await client?.stop({ graceMs: 5_000 }).catch(() => {});
    await provider.close().catch(() => {});
    await stopActionApi(api).catch(() => {});
    if (previous.HOME === undefined) delete process.env.HOME;
    else process.env.HOME = previous.HOME;
    if (previous.DEEPSEEK_BASE_URL === undefined) delete process.env.DEEPSEEK_BASE_URL;
    else process.env.DEEPSEEK_BASE_URL = previous.DEEPSEEK_BASE_URL;
    if (previous.DEEPSEEK_API_KEY === undefined) delete process.env.DEEPSEEK_API_KEY;
    else process.env.DEEPSEEK_API_KEY = previous.DEEPSEEK_API_KEY;
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  const daemon = new PersonalAgentDaemon({
    dataDir, workspace, lockPath: path.join(dataDir, 'daemon.lock'), connectors: [],
    profile: '', actionSocketPath: socketPath, dshBin: availability.bin, dshHomeMode: 'isolated',
    dshStartTimeoutMs: 120_000, dshRecycleSealedSessions: 64, dshWorkerConcurrency: 6,
    dshSkillRoots: ['workspace-dsh', 'data-dsh'],
  }, logger);
  client = daemon.createDshClient();
  await client.start();

  const pool = new DshWorkerPool({
    client,
    config: {
      dataDir, dshHomeMode: 'isolated', dshSkillRoots: [], actionSocketPath: socketPath,
    },
  });
  t.after(() => pool.close());
  const task = (fields = {}) => ({
    id: 't25', runtime: 'dsh', workdir: taskDir, native_session: null,
    session_id: '6d0f2a51-0000-4000-8000-000000000025', turns: 1, ...fields,
  });
  const start = (fields, text, authority) => pool.start({
    task: task(fields), prompt: text, authority, policy: 'authority fixture',
    model: 'deepseek-official/deepseek-flash', effort: null,
  }).done;

  const first = await start({}, 'first turn: call the tool', 'authority-token-1');
  assert.equal(first.error, null, first.error);
  assert.equal(typeof first.nativeSession, 'string');
  assert.deepEqual(state.calls, [{ tool: 'task_report', authority: 'authority-token-1' }]);

  // The daemon revokes the token when the turn ends; the same session runs a
  // second turn with a new one.
  state.valid.clear();
  state.valid.add('authority-token-2');
  const second = await start({ native_session: first.nativeSession, turns: 2 },
    'second turn: call the tool', 'authority-token-2');
  assert.equal(second.error, null, second.error);
  assert.deepEqual(state.calls, [
    { tool: 'task_report', authority: 'authority-token-1' },
    { tool: 'task_report', authority: 'authority-token-2' },
  ]);
  assert.equal(second.nativeSession, first.nativeSession, 'both turns ran in the same DSH session');
  assert.equal(provider.requests.length, 4, 'each turn made one tool call and one text answer');
});
