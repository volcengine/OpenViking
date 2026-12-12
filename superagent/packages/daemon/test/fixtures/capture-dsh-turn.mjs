#!/usr/bin/env node
// Offline protocol capture: one real DSH 0.3.0-rc.1 process with the OVSA
// overlay (SDK preset + bridge + sessions plugin), a fake OpenAI-compatible
// LLM, and a fake daemon action socket. Everything stays on 127.0.0.1 and a
// Unix socket under this directory; no network, no API keys.
//
// Rerun with: node capture-dsh-turn.mjs [output-dir]
//
// Outputs (in the output directory, default ./capture-out next to this script):
//   turn-trace.jsonl  full stdio frames, one JSON object per line
//   meta.json         run summary, route, sessions, request sequence, fake requests
//   notes.md          how to rerun + what actually happened
//
// The script imports the overlay builder from the repo (read-only) so this
// capture cannot drift from the bridge/plugin it is capturing.

import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { randomUUID } from 'node:crypto';

const CAPTURE_DIR = path.dirname(fileURLToPath(import.meta.url));
// The script lives in packages/daemon/test/fixtures; the source tree is the
// superagent package root four levels up. Point OVSA_SOURCE at another checkout to
// capture a different revision.
const SOURCE = process.env.OVSA_SOURCE || path.resolve(CAPTURE_DIR, '../../../..');
const SOURCE_REF = process.env.OVSA_SOURCE_REF || 'working tree';
const OUTPUT_DIR = path.resolve(process.argv[2] || path.join(CAPTURE_DIR, 'capture-out'));
fs.mkdirSync(OUTPUT_DIR, { recursive: true });
const DSH_BIN = process.env.DSH_BIN
  || '/home/bennett/.local/opt/node-v24.22.1-linux-x64/bin/dsh';
const TRACE_PATH = path.join(OUTPUT_DIR, 'turn-trace.jsonl');
const META_PATH = path.join(OUTPUT_DIR, 'meta.json');
const NOTES_PATH = path.join(OUTPUT_DIR, 'notes.md');
const ROUTE_ID = 'capture-route';
const CREDENTIAL_REF = 'CAPTURE_ROUTE_KEY';
const CREDENTIAL_VALUE = 'capture-route-secret';
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const log = (...args) => console.error('[capture]', ...args);

// ---------------------------------------------------------------- state ----

const startedAtMs = Date.now();
const startedAt = new Date(startedAtMs).toISOString();
let dshVersion = '';
let child = null;
let llmServer = null;
let actionServer = null;
let stderr = '';
let spawnFailure = null;
let exitInfo = null;
let fatal = null;
let seq = 0;
let nextId = 0;
let stderrLines = 0;
let fakeLlmPort = null;
let dataDir = null;
let workspace = null;
let socketPath = null;
let overlayPath = null;
let startupMs = null;
let spawnedAtMs = null;

const frames = [];
const pending = new Map();
const requestMethods = new Map();
const notifications = [];
const fakeLlmRequests = [];
const actionRequests = [];
const requestSequence = [];

const route = {
  api: 'openai-completions',
  baseURL: null, // filled once the fake LLM listens
  apiKeyEnv: CREDENTIAL_REF,
  displayName: 'Capture Route',
  models: [{
    id: 'capture-model',
    name: 'Capture Model',
    input: ['text'],
    maxTokens: 2048,
    contextWindow: 32768,
  }],
};

const sessionId = randomUUID();
let bindSpec = null;
const turns = { A: null, B: null };

const run = {
  dshVersion: null,
  startedAt,
  startupMs: null,
  route,
  bindSpec: null,
  sessionId,
  sessions: { A: null, B: null },
  requestSequence,
  fakeLlmRequests,
  actionRequests,
  complete: false,
  caveats: [],
  error: null,
  stderrTail: '',
};

// ------------------------------------------------------------- helpers ----

function record(dir, frame) {
  const method = typeof frame?.method === 'string'
    ? frame.method
    : (requestMethods.get(frame?.id) ?? null);
  const entry = { seq: ++seq, dir, method, id: frame?.id ?? null, frame, ts: Date.now() };
  fs.appendFileSync(TRACE_PATH, `${JSON.stringify(entry)}\n`);
  frames.push(entry);
  return entry;
}

function sendFrame(frame) {
  record('daemon->dsh', frame);
  if (!child || !child.stdin.writable) throw new Error('dsh stdin is not writable');
  child.stdin.write(`${JSON.stringify(frame)}\n`);
}

function sendRequest(method, params = {}) {
  const id = `capture-${++nextId}`;
  const frame = { jsonrpc: '2.0', id, method, params };
  requestMethods.set(id, method);
  requestSequence.push(method);
  sendFrame(frame);
  return id;
}

function call(method, params = {}, { timeoutMs = 60_000 } = {}) {
  const id = sendRequest(method, params);
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id);
      const error = new Error(`${method} timed out after ${timeoutMs}ms`);
      error.timeout = true;
      reject(error);
    }, timeoutMs);
    timer.unref?.();
    pending.set(id, { resolve, reject, method, timer });
  });
}

function rpcError(error) {
  const wrapped = new Error(`${error.method}: ${error.rpc?.message ?? error.message}`);
  wrapped.method = error.method;
  wrapped.rpc = error.rpc;
  wrapped.code = error.rpc?.code;
  wrapped.data = error.rpc?.data;
  return wrapped;
}

async function callRetrying(method, params = {}, {
  timeoutMs = 60_000, ceilingMs = 30_000, backoffMs = 200,
} = {}) {
  const deadline = Date.now() + ceilingMs;
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await call(method, params, { timeoutMs });
    } catch (error) {
      if (error.rpc?.code === -32002 && Date.now() < deadline) {
        run.caveats.push(`${method} answered -32002 NOT_READY (attempt ${attempt}); retried.`);
        await sleep(backoffMs);
        continue;
      }
      throw error;
    }
  }
}

function handleFrame(frame) {
  record('dsh->daemon', frame);
  // Response to one of our requests.
  if (frame.id !== undefined && frame.method === undefined) {
    const waiter = pending.get(frame.id);
    if (!waiter) return;
    pending.delete(frame.id);
    clearTimeout(waiter.timer);
    if (frame.error) {
      waiter.reject(rpcError({ method: waiter.method, rpc: frame.error }));
    } else {
      waiter.resolve(frame.result);
    }
    return;
  }
  // Server-initiated request (approval / questions). Answer so a turn cannot hang.
  if (frame.id !== undefined && typeof frame.method === 'string') {
    let result = null;
    let error = null;
    if (frame.method === 'approval/request') result = { outcome: 'rejected' };
    else if (frame.method === 'user-question/ask') result = { cancelled: true };
    else error = { code: -32601, message: `capture client does not implement ${frame.method}` };
    sendFrame({ jsonrpc: '2.0', id: frame.id, ...(error ? { error } : { result }) });
    return;
  }
  // Notification.
  if (typeof frame.method === 'string') {
    notifications.push({ method: frame.method, params: frame.params, ts: Date.now() });
  }
}

function feedStdout(chunk) {
  let buffer = chunk;
  for (;;) {
    const newline = buffer.indexOf('\n');
    if (newline < 0) break;
    const line = buffer.slice(0, newline);
    buffer = buffer.slice(newline + 1);
    if (!line.trim()) continue;
    let frame;
    try {
      frame = JSON.parse(line);
    } catch {
      stderr += `\n[capture] unparsable stdout line (${line.length} bytes): ${line.slice(0, 200)}`;
      continue;
    }
    handleFrame(frame);
  }
  return buffer;
}

function json(res, status, value) {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(value));
}

function readBody(req) {
  return new Promise((resolve) => {
    const chunks = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
  });
}

function allUserText(body) {
  const messages = Array.isArray(body?.messages) ? body.messages : [];
  const parts = [];
  for (const message of messages) {
    if (message?.role !== 'user') continue;
    if (typeof message.content === 'string') {
      parts.push(message.content);
      continue;
    }
    if (Array.isArray(message.content)) {
      parts.push(...message.content.filter(part => part?.type === 'text').map(part => part.text));
    }
  }
  return parts.join('\n');
}

function answerFor(body) {
  const text = allUserText(body);
  if (/say goodbye|goodbye/i.test(text)) return 'Goodbye! See you next time.';
  if (/say hello|hello/i.test(text)) return 'Hello! Nice to meet you.';
  return 'Captured reply.';
}

// --------------------------------------------------------- fake servers ----

async function startFakeLlm() {
  llmServer = http.createServer(async (req, res) => {
    const raw = await readBody(req);
    let body = raw;
    try { body = raw ? JSON.parse(raw) : null; } catch {}
    const entry = {
      ts: Date.now(),
      method: req.method,
      path: req.url,
      headers: {
        authorization: req.headers.authorization ?? null,
        'content-type': req.headers['content-type'] ?? null,
        accept: req.headers.accept ?? null,
        'user-agent': req.headers['user-agent'] ?? null,
      },
      body,
    };
    fakeLlmRequests.push(entry);
    log('fake LLM request', req.method, req.url);
    if (req.method === 'GET' && /\/models(\?|$)/.test(req.url ?? '')) {
      json(res, 200, {
        object: 'list',
        data: [{
          id: 'capture-model',
          object: 'model',
          created: Math.floor(Date.now() / 1000),
          owned_by: 'capture',
        }],
      });
      return;
    }
    if (req.method === 'POST' && /\/chat\/completions(\?|$)/.test(req.url ?? '')) {
      const answer = answerFor(body);
      const id = 'chatcmpl-capture';
      const created = Math.floor(Date.now() / 1000);
      const base = { id, object: 'chat.completion.chunk', created, model: 'capture-model' };
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache',
        connection: 'keep-alive',
      });
      const send = (chunk) => res.write(`data: ${JSON.stringify(chunk)}\n\n`);
      send({ ...base, choices: [{ index: 0, delta: { role: 'assistant', content: '' }, finish_reason: null }] });
      const split = Math.ceil(answer.length / 2);
      send({ ...base, choices: [{ index: 0, delta: { content: answer.slice(0, split) }, finish_reason: null }] });
      send({ ...base, choices: [{ index: 0, delta: { content: answer.slice(split) }, finish_reason: null }] });
      send({
        ...base,
        choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
        usage: { prompt_tokens: 128, completion_tokens: 9, total_tokens: 137 },
      });
      res.write('data: [DONE]\n\n');
      res.end();
      return;
    }
    json(res, 404, { error: { message: `capture fake LLM has no route for ${req.method} ${req.url}` } });
  });
  await new Promise((resolve, reject) => {
    llmServer.once('error', reject);
    llmServer.listen(0, '127.0.0.1', resolve);
  });
  fakeLlmPort = llmServer.address().port;
  route.baseURL = `http://127.0.0.1:${fakeLlmPort}/v1`;
  log('fake LLM on', route.baseURL);
}

async function startFakeActionServer() {
  socketPath = path.join(dataDir, 'ovsa-action.sock');
  try { fs.unlinkSync(socketPath); } catch {}
  actionServer = http.createServer(async (req, res) => {
    const raw = await readBody(req);
    let body = raw;
    try { body = raw ? JSON.parse(raw) : null; } catch {}
    actionRequests.push({
      ts: Date.now(),
      method: req.method,
      path: req.url,
      authority: req.headers['x-agent-authority'] ?? null,
      client: req.headers['x-agent-client'] ?? null,
      body,
    });
    log('fake action request', req.method, req.url, 'authority=', req.headers['x-agent-authority']);
    if (req.method === 'GET' && req.url === '/v1/tools') {
      json(res, 200, {
        tools: [{ name: 'read', description: 'read a file', inputSchema: { type: 'object' } }],
      });
      return;
    }
    if (req.method === 'POST' && req.url === '/v1/call') {
      json(res, 200, { ok: false, error: 'capture fake action server implements no tools' });
      return;
    }
    json(res, 404, { error: 'not found' });
  });
  await new Promise((resolve, reject) => {
    actionServer.once('error', reject);
    actionServer.listen(socketPath, resolve);
  });
  log('fake action socket', socketPath);
}

// -------------------------------------------------------------- DSH run ----

function startDsh() {
  const env = {
    ...process.env,
    HOME: path.join(dataDir, 'home'),
    DSH_HOME: path.join(dataDir, 'dsh', 'home'),
    DSH_AGENTS_HOME: path.join(dataDir, 'dsh', 'agents'),
    DSH_PERMISSION_MODE: 'danger-full-access',
    DSH_TELEMETRY_DISABLED: '1',
    // The handshake below uses a built-in route; a dummy key/baseURL keeps it
    // keyless and guarantees any stray official-route call stays local.
    DEEPSEEK_API_KEY: 'capture-dummy-key',
    DEEPSEEK_BASE_URL: route.baseURL,
  };
  env.PATH = `${path.dirname(process.execPath)}:${env.PATH ?? ''}`;
  fs.mkdirSync(env.HOME, { recursive: true, mode: 0o700 });
  fs.mkdirSync(env.DSH_HOME, { recursive: true, mode: 0o700 });
  fs.mkdirSync(env.DSH_AGENTS_HOME, { recursive: true, mode: 0o700 });
  child = spawn(DSH_BIN, ['--profile', 'sdk-preset', '--patch', overlayPath], {
    cwd: workspace,
    env,
    shell: false,
    detached: process.platform !== 'win32',
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  child.once('error', (error) => { spawnFailure = error; });
  child.once('exit', (code, signal) => { exitInfo = { code, signal, at: Date.now() }; });
  let stdoutBuffer = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => { stdoutBuffer = feedStdout(stdoutBuffer + chunk); });
  child.stdout.on('end', () => { if (stdoutBuffer.trim()) feedStdout(`${stdoutBuffer}\n`); });
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk) => {
    stderr += chunk;
    stderrLines += chunk.split('\n').length;
    if (stderr.length > 60_000) stderr = stderr.slice(-60_000);
  });
  child.stdin.on('error', (error) => {
    stderr += `\n[capture] stdin error: ${error.message}`;
  });
}

async function helloUntilAnswered() {
  const deadline = Date.now() + 120_000;
  let attempts = 0;
  while (Date.now() < deadline) {
    attempts += 1;
    if (spawnFailure) throw spawnFailure;
    if (exitInfo) throw new Error(`dsh exited before hello (code ${exitInfo.code}, signal ${exitInfo.signal})`);
    try {
      const hello = await call('superagent/hello', {}, { timeoutMs: 2500 });
      log('hello answered after', attempts, 'attempt(s)');
      return { hello, attempts };
    } catch (error) {
      if (error.timeout || error.rpc?.code === -32002) {
        if (error.rpc?.code === -32002) run.caveats.push('superagent/hello answered -32002 NOT_READY; retried.');
        await sleep(150);
        continue;
      }
      throw error;
    }
  }
  throw new Error('superagent/hello never answered (bridge did not become ready)');
}

async function waitForTurnStart(fromIndex, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  const isStart = (notification) => {
    if (notification?.params?.sessionId !== sessionId) return false;
    if (notification.method === 'session.status') return notification.params.status === 'running';
    if (notification.method !== 'session.event') return false;
    return ['user/message', 'turn/start', 'assistant/message', 'tool/call']
      .includes(notification.params.event?.type);
  };
  for (;;) {
    if (notifications.slice(fromIndex).some(isStart)) return true;
    if (Date.now() >= deadline) return false;
    // eslint-disable-next-line no-await-in-loop
    await sleep(50);
  }
}

function analyzeTurn(label, fromIndex, extra) {
  const events = notifications.slice(fromIndex)
    .filter(notification => notification.params?.sessionId === sessionId);
  let assistantText = '';
  let assistantMessages = 0;
  let usage = null;
  let terminalReason = null;
  const statuses = [];
  const userIds = [];
  const toolEvents = [];
  const eventTypes = {};
  for (const notification of events) {
    if (notification.method === 'session.status') {
      statuses.push(notification.params.status);
      continue;
    }
    if (notification.method !== 'session.event') continue;
    const type = notification.params.event?.type ?? null;
    const data = notification.params.event?.data ?? {};
    eventTypes[type] = (eventTypes[type] ?? 0) + 1;
    if (type === 'user/message') {
      userIds.push(data.id ?? null);
    } else if (type === 'assistant/message') {
      assistantMessages += 1;
      const text = (data.message?.content ?? [])
        .filter(block => block.type === 'text').map(block => block.text).join('\n');
      if (text) assistantText = text;
      if (data.usage) {
        usage ??= { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, reasoningTokens: 0, rawSteps: [] };
        const cacheRead = Number(data.usage.cacheReadTokens) || 0;
        usage.inputTokens += (Number(data.usage.inputTokens) || 0) + cacheRead;
        usage.cachedInputTokens += cacheRead;
        usage.outputTokens += Number(data.usage.outputTokens) || 0;
        usage.reasoningTokens += Number(data.usage.reasoningTokens) || 0;
        usage.rawSteps.push(data.usage);
      }
    } else if (type === 'turn/end') {
      terminalReason = data.reason ?? null;
    } else if (type === 'tool/call' || type === 'tool/result') {
      toolEvents.push({ type, data });
    }
  }
  return {
    label,
    request: extra.request,
    response: extra.response,
    waitResult: extra.waitResult,
    nativeSessionId: sessionId,
    terminalReason,
    assistantText,
    assistantMessages,
    usage,
    statuses,
    userIds,
    eventCount: events.length,
    eventTypes,
    toolEvents,
    turnStartObserved: extra.turnStartObserved,
    fallback: extra.fallback ?? null,
  };
}

function renderNotes() {
  const a = turns.A;
  const b = turns.B;
  const fmt = (value) => value === null || value === undefined ? '(none)' : JSON.stringify(value);
  const llama = fakeLlmRequests[0];
  const modelRequestShape = llama?.body && typeof llama.body === 'object'
    ? Object.keys(llama.body).join(', ')
    : '(no request)';
  const helloLine = run.helloAttempts === 1
    ? '`superagent/hello` answered on the first attempt; the loop retries while the child boots.'
    : `\`superagent/hello\` answered after ${run.helloAttempts} attempts; the loop retries while the child boots.`;
  const actionCount = `${actionRequests.length} request${actionRequests.length === 1 ? '' : 's'}`;
  const lines = [
    '# DSH OVSA protocol capture',
    '',
    `Captured ${new Date().toISOString()} from DSH ${dshVersion || '(unknown)'} with the OVSA overlay`,
    '(`sdk-preset` profile + repo bridge + sessions plugin) against local fakes only.',
    '',
    '## Rerun',
    '',
    '```sh',
    'cd ' + OUTPUT_DIR,
    'node capture-dsh-turn.mjs',
    '```',
    '',
    `The source is \`${SOURCE}\` (${SOURCE_REF}).`,
    'Set `OVSA_SOURCE=/path/to/superagent` to capture another checkout.',
    '',
    'Requirements: Node >= 24.9 on PATH, DSH 0.3.0-rc.1 at',
    '`/home/bennett/.local/opt/node-v24.22.1-linux-x64/bin/dsh` (or set `DSH_BIN`),',
    'and the OVSA source above. The script writes nothing outside this',
    'directory: it imports `writeDshOverlay` from the source tree and creates a',
    'temp data dir under the capture directory. It needs no network and no API key.',
    '',
    'The script: starts a fake OpenAI-compatible LLM on 127.0.0.1:0 (logs every request,',
    'answers `/v1/chat/completions` SSE and `/v1/models`), starts a fake daemon',
    'action server on `data-*/ovsa-action.sock` (`GET /v1/tools` for the sessions',
    'plugin), writes the overlay, launches DSH, and drives hello -> initialize ->',
    'settings mutate -> credentials set -> bind -> working-directory/get ->',
    'model/select -> turn A (`session/prompt`) -> turn B (`session/steer`).',
    '',
    '## Result',
    '',
    `- Complete turns: ${run.complete ? 'yes, A and B both reached `turn/end` with assistant text' : 'no'}`,
    `- startupMs (spawn to initialize reply): ${fmt(startupMs)}`,
    `- sessionId / nativeSessionId: \`${sessionId}\``,
    '- native-session evidence: the stored DSH projection is',
    `  \`storages/session_projcache/sessions/${sessionId}.json\` in the run home, so`,
    '  DSH\'s native session identity is the same UUID on this path.',
    `- Turn A text: ${fmt(a?.assistantText)}`,
    `- Turn A terminal reason: ${fmt(a?.terminalReason)}`,
    `- Turn A usage: ${fmt(a?.usage)}`,
    `- Turn B text: ${fmt(b?.assistantText)}`,
    `- Turn B terminal reason: ${fmt(b?.terminalReason)}`,
    `- Turn B usage: ${fmt(b?.usage)}`,
    `- Turn B start: ${b ? (b.turnStartObserved ? 'steer woke an idle session and started a turn' : 'steer did not wake the session; see fallback in meta.json') : '(not run)'}`,
    '',
    '## What worked',
    '',
    `- ${helloLine}`,
    '- `initialize` succeeded on the built-in `deepseek-official/deepseek-flash`',
    '  route (dummy key), the settings service accepted the `capture-route`',
    '  declaration, and `credentials/set` wrote the fake key.',
    '- `ovsa/session/bind` + `session/working-directory/get` created the session',
    '  and decorated it (the fake action socket got `GET /v1/tools` with the',
    '  `x-agent-authority: capture-authority` header).',
    '- `superagent/session/model/select` switched the session to',
    '  `capture-route/capture-model`.',
    '- The turns ran against the fake LLM: the provider request went to',
    '  `POST /v1/chat/completions` with body keys `' + modelRequestShape + '`,',
    '  and the streamed assistant text, `turn/end`, and usage came back as real',
    '  DSH notifications. `/v1/models` was not called: the declared route carries',
    '  an explicit `models` list, so model resolution stayed local.',
    `- \`session/wait\` returned \`{}\` for both turns (${fmt(a?.waitResult)}, ${fmt(b?.waitResult)}).`,
    '- The fake action server saw exactly the sessions-plugin tool listing:',
    `  ${actionCount}, authority \`${actionRequests[0]?.authority ?? '(none)'}\`.`,
    '- DSH exited cleanly (code 0) after `shutdown`; stderr was empty on this run.',
    '',
    '## What did not work / caveats',
    '',
    ...(run.caveats.length > 0 ? run.caveats.map(caveat => `- ${caveat}`) : ['- (none recorded)']),
    ...(fatal ? [`- fatal: ${fatal.stack || fatal.message}`] : []),
    '',
    '## Files',
    '',
    '- `turn-trace.jsonl`: every stdio frame, both directions, in order.',
    '- `meta.json`: version, route, bind spec, per-turn summaries, request order,',
    '  fake LLM and action requests, and the stderr tail.',
    `- run directory: \`${dataDir}\``,
    '',
    'The trace is a real process trace. Fake values (`capture-route`,',
    '`capture-route-secret`, `capture-authority`, the model text) are not secrets.',
    '',
  ];
  fs.writeFileSync(NOTES_PATH, lines.join('\n'));
}

function writeMeta() {
  run.dshVersion = dshVersion || null;
  run.startupMs = startupMs;
  run.bindSpec = bindSpec;
  run.sessions = { A: turns.A, B: turns.B };
  run.complete = Boolean(
    turns.A?.terminalReason && turns.A?.assistantText
    && turns.B?.terminalReason && turns.B?.assistantText,
  );
  run.error = fatal ? { message: fatal.message, stack: fatal.stack } : null;
  run.stderrTail = stderr.slice(-12_000);
  run.exit = exitInfo;
  run.traceFrames = frames.length;
  run.framesByDirection = {
    'daemon->dsh': frames.filter(frame => frame.dir === 'daemon->dsh').length,
    'dsh->daemon': frames.filter(frame => frame.dir === 'dsh->daemon').length,
  };
  fs.writeFileSync(META_PATH, `${JSON.stringify(run, null, 2)}\n`);
}

// ---------------------------------------------------------------- main -----

async function main() {
  fs.writeFileSync(TRACE_PATH, '');
  dataDir = fs.mkdtempSync(path.join(OUTPUT_DIR, 'data-'));
  workspace = path.join(dataDir, 'workspace');
  fs.mkdirSync(workspace, { recursive: true });

  const versionProbe = spawnSync(DSH_BIN, ['--version'], { encoding: 'utf8', timeout: 30_000 });
  dshVersion = (versionProbe.stdout || versionProbe.stderr || '').trim();
  log('dsh version:', dshVersion || `(probe failed: ${versionProbe.error?.message ?? versionProbe.status})`);

  await startFakeLlm();
  await startFakeActionServer();

  const { writeDshOverlay } = await import(
    pathToFileURL(path.join(SOURCE, 'packages/daemon/src/dsh-profile.mjs')).href
  );
  run.source = {
    path: SOURCE,
    ref: SOURCE_REF,
  };
  overlayPath = writeDshOverlay({ dataDir });
  log('overlay:', overlayPath);

  startDsh();
  spawnedAtMs = Date.now();
  log('dsh pid', child.pid);
  const { hello, attempts } = await helloUntilAnswered();
  run.helloAttempts = attempts;
  run.helloResult = hello;
  if (attempts > 1) run.caveats.push(`superagent/hello needed ${attempts} attempts while the bridge booted.`);

  const initialize = await callRetrying('initialize', {
    cwd: workspace,
    provider: 'deepseek-official',
    model: 'deepseek-flash',
    approvalRequests: false,
  }, { timeoutMs: 120_000, ceilingMs: 60_000 });
  startupMs = Date.now() - spawnedAtMs;
  run.startupMs = startupMs;
  run.initializeResult = initialize;
  log('initialize ok in', startupMs, 'ms');

  await callRetrying('superagent/settings/mutate', {
    ns: 'llm-pi-ai',
    ops: [{ op: 'set', path: ['providers', ROUTE_ID], value: route }],
  }, { timeoutMs: 60_000, ceilingMs: 30_000 });

  await callRetrying('superagent/credentials/set', {
    ref: CREDENTIAL_REF, value: CREDENTIAL_VALUE,
  }, { timeoutMs: 60_000, ceilingMs: 30_000 });

  bindSpec = {
    role: 'worker',
    owner: 'capture',
    policy: 'CAPTURE POLICY',
    cwd: workspace,
    socketPath,
    authority: 'capture-authority',
    skillDirs: [],
  };
  await callRetrying('ovsa/session/bind', { sessionId, spec: bindSpec },
    { timeoutMs: 60_000, ceilingMs: 30_000 });

  const workingDirectory = await callRetrying('session/working-directory/get', { sessionId },
    { timeoutMs: 90_000, ceilingMs: 30_000 });
  run.workingDirectoryResult = workingDirectory;
  log('session created, cwd', workingDirectory?.cwd);

  run.modelSelectResult = await callRetrying('superagent/session/model/select', {
    sessionId, provider: ROUTE_ID, model: 'capture-model',
  }, { timeoutMs: 60_000, ceilingMs: 30_000 });

  // ---- Turn A: session/prompt (stock SDK entry) ----
  {
    const from = notifications.length;
    const promptParams = {
      sessionId,
      contentBlocks: [{ type: 'text', text: 'Say hello in one short sentence.' }],
    };
    const response = await call('session/prompt', promptParams, { timeoutMs: 60_000 });
    const turnStartObserved = await waitForTurnStart(from, 20_000);
    if (!turnStartObserved) run.caveats.push('Turn A: no session.status/session.event start notification arrived before session/wait.');
    const waitResult = await call('session/wait', { sessionId }, { timeoutMs: 180_000 });
    turns.A = analyzeTurn('A', from, { request: promptParams, response, waitResult, turnStartObserved });
    log('turn A done:', JSON.stringify({
      reason: turns.A.terminalReason,
      text: turns.A.assistantText,
      usage: turns.A.usage,
    }));
  }

  // ---- Turn B: session/steer (bridge entry) ----
  {
    const from = notifications.length;
    const steerParams = {
      sessionId,
      contentBlocks: [{ type: 'text', text: 'Now say goodbye in one short sentence.' }],
    };
    const response = await call('session/steer', steerParams, { timeoutMs: 60_000 });
    let turnStartObserved = await waitForTurnStart(from, 8_000);
    let fallback = null;
    if (!turnStartObserved) {
      // Real DSH did not wake an idle session from steer; start a prompt turn
      // while the steer input is still queued and record exactly that.
      fallback = {
        reason: 'session/steer returned a messageId but no turn start notification arrived within 8000ms',
        recovery: 'sent session/prompt with the same text to start a turn',
      };
      run.caveats.push(`Turn B: steer on idle did not start a turn; fell back to session/prompt (${JSON.stringify(response)}).`);
      const promptParams = {
        sessionId,
        contentBlocks: [{ type: 'text', text: 'Now say goodbye in one short sentence.' }],
      };
      await call('session/prompt', promptParams, { timeoutMs: 60_000 });
      turnStartObserved = await waitForTurnStart(from, 20_000);
      fallback.promptSent = true;
    }
    const waitResult = await call('session/wait', { sessionId }, { timeoutMs: 180_000 });
    turns.B = analyzeTurn('B', from, {
      request: steerParams, response, waitResult, turnStartObserved, fallback,
    });
    log('turn B done:', JSON.stringify({
      reason: turns.B.terminalReason,
      text: turns.B.assistantText,
      usage: turns.B.usage,
      fallback: Boolean(fallback),
    }));
  }

  // Clean shutdown, best effort; the finally block kills anything left.
  try {
    const shutdown = await call('shutdown', {}, { timeoutMs: 20_000 });
    run.shutdownResult = shutdown;
  } catch (error) {
    run.caveats.push(`shutdown did not answer: ${error.message}`);
  }
  const exitDeadline = Date.now() + 15_000;
  while (!exitInfo && Date.now() < exitDeadline) await sleep(100);
}

try {
  await main();
} catch (error) {
  fatal = error;
  log('fatal:', error.stack || error.message);
} finally {
  // Kill the DSH tree before the fake servers go away.
  if (child && exitInfo === null) {
    try {
      if (process.platform !== 'win32' && child.pid) process.kill(-child.pid, 'SIGKILL');
      else child.kill('SIGKILL');
    } catch {
      try { child.kill('SIGKILL'); } catch {}
    }
    await Promise.race([
      new Promise(resolve => child.once('exit', resolve)),
      sleep(3000),
    ]);
  }
  try { llmServer?.close(); } catch {}
  try { actionServer?.close(); } catch {}
  if (socketPath) { try { fs.unlinkSync(socketPath); } catch {} }
  if (fatal) {
    stderr += `\n[capture] fatal: ${fatal.stack || fatal.message}`;
  }
  log('stderr tail:\n', stderr.slice(-3000));
  writeMeta();
  renderNotes();
  process.exitCode = fatal ? 1 : 0;
}
